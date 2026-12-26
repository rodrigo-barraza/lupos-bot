import { randomUUID } from "node:crypto";
import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import PrismService from "#root/services/PrismService.ts";
import config from "#root/config.ts";
import utilities from "#root/utilities.ts";
import {
  buildTaskDescription,
  buildUserMessage,
  describeChat,
  describePeople,
} from "#root/jobs/scheduled/RandomTagRequest.ts";
import type { SelectedMember } from "#root/jobs/scheduled/RandomTagRequest.ts";
import type { Client, Guild, GuildMember } from "discord.js";

const { consoleLog } = utilities;

const INTERVAL_MIN_MS = 10 * 60 * 1000; // 10 minutes
const INTERVAL_MAX_MS = 60 * 60 * 1000; // 60 minutes

function getRandomInterval() {
  return utilities.getRandomInterval(INTERVAL_MIN_MS, INTERVAL_MAX_MS);
}

interface RandomTagJobConfig {
  client: Client;
  guildId: string;
  channelId: string;
}

// The categories whose text channels are scanned for active users
const CATEGORY_IDS = [
  "610921893071028408",
  "610924121311674415",
  "609652454375555082",
];

/** Whoever wrote among the last 100 messages of those channels, by id. */
async function findActiveAuthors(
  guild: Guild,
): Promise<Map<string, GuildMember>> {
  const activeAuthors = new Map<string, GuildMember>(); // userId -> member

  for (const [, ch] of guild.channels.cache) {
    if (ch.type !== 0) continue; // GuildText = 0
    if (!ch.parentId || !CATEGORY_IDS.includes(ch.parentId)) continue;

    try {
      const msgs = await ch.messages.fetch({ limit: 100 });
      for (const [, message] of msgs) {
        if (message.author.bot) continue;
        if (!activeAuthors.has(message.author.id) && message.member) {
          activeAuthors.set(message.author.id, message.member);
        }
      }
    } catch {
      // Channel may be inaccessible — skip silently
    }
  }

  return activeAuthors;
}

/** Pick 3 random active members (or fewer if pool is small) */
function pickTargets(membersArray: GuildMember[]): SelectedMember[] {
  const TARGET_COUNT = Math.min(3, membersArray.length);
  const selectedMembers: SelectedMember[] = [];
  const usedIndices = new Set<number>();

  while (selectedMembers.length < TARGET_COUNT) {
    const index = Math.floor(Math.random() * membersArray.length);
    if (usedIndices.has(index)) continue;
    usedIndices.add(index);
    const member = membersArray[index];
    selectedMembers.push({
      member: member,
      displayName:
        member.displayName || member.user.globalName || member.user.username,
      username: member.user.username,
      id: member.user.id,
    });
  }

  return selectedMembers;
}

function fastModel() {
  return config.LANGUAGE_MODEL_TYPE === "GOOGLE"
    ? config.GOOGLE_LANGUAGE_MODEL_FAST
    : config.LANGUAGE_MODEL_TYPE === "OPENAI"
      ? config.FAST_LANGUAGE_MODEL_OPENAI
      : config.LANGUAGE_MODEL_TYPE === "LOCAL"
        ? config.FAST_LANGUAGE_MODEL_LOCAL
        : config.ANTHROPIC_LANGUAGE_MODEL_FAST;
}

/** Ensure the message actually contains all mentions */
function withEveryTag(text: string, selectedMembers: SelectedMember[]) {
  let finalMessage = text.trim();
  for (const person of selectedMembers) {
    if (!finalMessage.includes(`<@${person.id}>`)) {
      finalMessage = `<@${person.id}> ${finalMessage}`;
    }
  }
  return finalMessage;
}

/**
 * RandomTagJob — April Fools scheduled job.
 *
 * Every 10 to 60 minutes, Lupos picks up to three active members of a guild,
 * reads the recent conversation of a channel, generates a contextual message
 * tagging them, and sends it there unprompted. Maximum chaos energy.
 */

async function randomTag({ client, guildId, channelId }: RandomTagJobConfig) {
  let activeTypingInterval: NodeJS.Timeout | null = null;
  try {
    const guild = client.guilds.cache.get(guildId);
    if (!guild) {
      consoleLog("!", `[RandomTagJob] Guild ${guildId} not found`);
      return;
    }

    const channel = DiscordUtilityService.getChannelById(client, channelId) as
      | import("discord.js").TextChannel
      | undefined;
    if (!channel) {
      consoleLog("!", `[RandomTagJob] Channel ${channelId} not found`);
      return;
    }

    const activeAuthors = await findActiveAuthors(guild);
    if (activeAuthors.size === 0) {
      consoleLog(
        "!",
        `[RandomTagJob] No active human authors found in target categories`,
      );
      return;
    }

    const selectedMembers = pickTargets(Array.from(activeAuthors.values()));
    const namesStr = selectedMembers
      .map((s: SelectedMember) => s.displayName)
      .join(", ");
    consoleLog(
      "=",
      `[RandomTagJob] 🎯 Targeting: ${namesStr} [pool: ${activeAuthors.size} active users]`,
    );

    // Fetch recent messages from the channel for context
    const recentMessages = await DiscordUtilityService.fetchMessages(
      client,
      channelId,
      { limit: 30 },
    );

    // If the last message was from Lupos, skip — don't double-post
    if (recentMessages && recentMessages.size > 0) {
      const lastMsg = recentMessages.first();
      if (client.user && lastMsg?.author.id === client.user.id) {
        consoleLog(
          "=",
          `[RandomTagJob] ⏭️ Last message was from Lupos, skipping this round`,
        );
        return;
      }
    }

    const conversationContext = describeChat(recentMessages);
    const peopleContext = await describePeople(guildId, selectedMembers);

    const agentContext: Record<string, unknown> = {
      platform: "discord",
      guildId,
      channelId,
      participantUserIds: selectedMembers.map((s: SelectedMember) => s.id),
      platformContext: {
        description: buildTaskDescription(selectedMembers),
        ids: `# Discord IDs\n- Guild ID: ${guildId}\n- Channel ID: ${channelId}`,
      },
    };

    const userMessage = buildUserMessage(
      selectedMembers,
      peopleContext,
      conversationContext,
    );

    // Start typing indicator while generating — mirrored into the outer
    // catch so a throwing generation can't leak an eternal typing loop.
    activeTypingInterval =
      await DiscordUtilityService.startTypingInterval(channel);
    const typingInterval = activeTypingInterval;

    const agentResponse = await PrismService.generateAgentResponse({
      messages: [{ role: "user", content: userMessage }],
      type: config.LANGUAGE_MODEL_TYPE || "",
      model: fastModel() || "",
      agentContext,
      maxTokens: 1024,
      // Its own: a member's turn may be running beside it.
      traceId: randomUUID(),
    });

    const generatedText = agentResponse.text;

    if (!generatedText) {
      DiscordUtilityService.clearTypingInterval(typingInterval);
      consoleLog("!", `[RandomTagJob] No text generated, skipping`);
      return;
    }

    const finalMessage = withEveryTag(generatedText, selectedMembers);

    // Send the message to the channel
    await channel.send(finalMessage);
    consoleLog(
      "=",
      `[RandomTagJob] ✅ Sent message tagging ${namesStr}: ${finalMessage.substring(0, 120)}...`,
    );
    DiscordUtilityService.clearTypingInterval(typingInterval);
  } catch (error: unknown) {
    if (activeTypingInterval) {
      DiscordUtilityService.clearTypingInterval(activeTypingInterval);
    }
    consoleLog("!", `[RandomTagJob] Error: ${(error as Error).message}`);
    console.error(error);
  }
}

const RandomTagJob = {
  startJob({ client, guildId, channelId }: RandomTagJobConfig) {
    const scheduleNext = () => {
      const delay = getRandomInterval();
      const delayMinutes = (delay / 60_000).toFixed(1);
      consoleLog(
        "=",
        `[RandomTagJob] 🎯 Next random tag in ${delayMinutes} minutes`,
      );
      setTimeout(async () => {
        await randomTag({ client, guildId, channelId });
        scheduleNext();
      }, delay);
    };

    consoleLog(
      "=",
      `[RandomTagJob] 🎯 Starting random tag job (10-60 min interval) for guild ${guildId}, channel ${channelId}`,
    );

    // Initial delay then start the loop
    setTimeout(() => {
      randomTag({ client, guildId, channelId }).then(scheduleNext);
    }, 10_000);
  },
};

export default RandomTagJob;
