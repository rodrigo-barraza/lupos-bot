import { SlashCommandBuilder } from "discord.js";
import type {
  ChatInputCommandInteraction,
  Guild,
  SlashCommandIntegerOption,
} from "discord.js";
import type { Document } from "mongodb";
import {
  getMongoDb,
  addTimePeriodOptions,
  resolvePeriod,
  shuffleArray,
} from "./commandUtils.ts";
import { EXCLUDE_SOFT_DELETED } from "#root/constants.ts";
import { computeVisibleChannels } from "#root/services/discord/ChannelVisibility.ts";
import { playRound } from "./guesswhoRound.ts";
import type { GuessOption } from "./guesswhoRound.ts";

/** The channels and threads whose messages may be repeated in public. */
function publicChannelIds(guild: Guild): string[] {
  const { channelIds, threadIds } = computeVisibleChannels(guild, null);
  return [...channelIds, ...threadIds];
}

export default {
  data: addTimePeriodOptions(
    new SlashCommandBuilder()
      .setName("guesswho")
      .setDescription("Guess the user from an anonymous message quote"),
  ).addIntegerOption((option: SlashCommandIntegerOption) =>
    option
      .setName("min_length")
      .setDescription("Minimum message length (default: 20)")
      .setRequired(false)
      .setMinValue(5)
      .setMaxValue(500),
  ),

  guildOnly: true,

  async execute(interaction: ChatInputCommandInteraction) {
    const db = getMongoDb();
    const messagesCollection = db.collection("Messages");

    await interaction.deferReply();

    // The quote comes from the channel the game is played in, and only when
    // @everyone can read it; the names to choose from follow the same rule.
    const { channelId } = interaction;
    const publicChannels = publicChannelIds(interaction.guild!);
    if (!publicChannels.includes(channelId)) {
      return interaction.editReply({
        content: "❓ Play this in a channel everyone here can read!",
      });
    }
    const minLength = interaction.options.getInteger("min_length") || 20;

    const { unixStartDate, label: periodLabel } = resolvePeriod(interaction);

    const invokerId = interaction.user.id;

    const match: Record<string, unknown> = {
      ...EXCLUDE_SOFT_DELETED,
      createdTimestamp: { $gte: unixStartDate },
      guildId: interaction.guildId,
      channelId,
      "author.bot": { $ne: true },
      "author.id": { $ne: invokerId },
      content: {
        $exists: true,
        $ne: "",
        $not: { $regex: "^[!./]" },
      },
      $expr: {
        $gte: [{ $strLenCP: "$content" }, minLength],
      },
    };

    let chosenMessage: Document | null = null;
    const nowTimestamp = Date.now();
    const maximumAttempts = 15;

    // Try to find a message using the fast random timestamp method
    for (let attemptIndex = 0; attemptIndex < maximumAttempts; attemptIndex++) {
      const randomTimestamp =
        unixStartDate +
        Math.floor(Math.random() * (nowTimestamp - unixStartDate));

      // Query a batch of messages after the random timestamp
      let messageBatch = await messagesCollection
        .find({
          ...EXCLUDE_SOFT_DELETED,
          guildId: interaction.guildId,
          channelId,
          createdTimestamp: { $gte: randomTimestamp },
        })
        .sort({ createdTimestamp: 1 })
        .limit(100)
        .toArray();

      // If batch is empty, try looking before the random timestamp
      if (messageBatch.length === 0) {
        messageBatch = await messagesCollection
          .find({
            ...EXCLUDE_SOFT_DELETED,
            guildId: interaction.guildId,
            channelId,
            createdTimestamp: { $lte: randomTimestamp, $gte: unixStartDate },
          })
          .sort({ createdTimestamp: -1 })
          .limit(100)
          .toArray();
      }

      // Filter the batch in-memory for our game requirements
      const validMessages = messageBatch.filter((messageDocument: Document) => {
        if (messageDocument.author?.bot === true) return false;
        if (messageDocument.author?.id === invokerId) return false;
        if (!messageDocument.content || messageDocument.content === "")
          return false;
        if (/^[!./]/.test(messageDocument.content)) return false;
        if (messageDocument.content.length < minLength) return false;
        return true;
      });

      if (validMessages.length > 0) {
        // Pick a random message from the valid messages in this batch
        const randomIndex = Math.floor(Math.random() * validMessages.length);
        chosenMessage = validMessages[randomIndex];
        break;
      }
    }

    // Fallback to slow aggregation only if the extremely fast method yields nothing
    if (!chosenMessage) {
      const fallbackMessages = await messagesCollection
        .aggregate([{ $match: match }, { $sample: { size: 1 } }])
        .toArray();
      if (fallbackMessages.length > 0) {
        chosenMessage = fallbackMessages[0];
      }
    }

    if (!chosenMessage) {
      await interaction.editReply({
        content:
          "No suitable messages found in the specified time period. Try adjusting your parameters!",
      });
      return;
    }

    const message = chosenMessage;
    const correctUserId = message.author.id;
    const correctUsername = message.author.username;

    // Create message link
    const messageLink = `https://discord.com/channels/${message.guildId}/${message.channelId}/${message.id}`;

    // Get 7 other random users from the same time period as decoys
    const uniqueDecoys = new Map<
      string,
      { _id: string; username: string; defaultAvatarURL: string }
    >();

    // Try to find decoy users using fast random timestamp queries
    for (
      let attemptIndex = 0;
      attemptIndex < maximumAttempts && uniqueDecoys.size < 7;
      attemptIndex++
    ) {
      const randomTimestamp =
        unixStartDate +
        Math.floor(Math.random() * (nowTimestamp - unixStartDate));

      let decoyMessageBatch = await messagesCollection
        .find({
          ...EXCLUDE_SOFT_DELETED,
          guildId: interaction.guildId,
          channelId,
          createdTimestamp: { $gte: randomTimestamp },
        })
        .sort({ createdTimestamp: 1 })
        .limit(100)
        .toArray();

      if (decoyMessageBatch.length === 0) {
        decoyMessageBatch = await messagesCollection
          .find({
            ...EXCLUDE_SOFT_DELETED,
            guildId: interaction.guildId,
            channelId,
            createdTimestamp: { $lte: randomTimestamp, $gte: unixStartDate },
          })
          .sort({ createdTimestamp: -1 })
          .limit(100)
          .toArray();
      }

      for (const messageDocument of decoyMessageBatch) {
        const author = messageDocument.author;
        if (!author || author.bot === true) continue;

        const authorId = String(author.id);
        if (authorId === correctUserId || authorId === invokerId) continue;

        uniqueDecoys.set(authorId, {
          _id: authorId,
          username: author.username,
          defaultAvatarURL: author.defaultAvatarURL || author.avatar || "",
        });

        if (uniqueDecoys.size === 7) {
          break;
        }
      }
    }

    // If we still don't have 7 decoys, fetch from recent messages in the guild (very fast index scan)
    if (uniqueDecoys.size < 7) {
      const recentMessages = await messagesCollection
        .find({
          ...EXCLUDE_SOFT_DELETED,
          guildId: interaction.guildId,
          channelId: { $in: publicChannels },
        })
        .sort({ createdTimestamp: -1 })
        .limit(200)
        .toArray();

      for (const messageDocument of recentMessages) {
        const author = messageDocument.author;
        if (!author || author.bot === true) continue;

        const authorId = String(author.id);
        if (authorId === correctUserId || authorId === invokerId) continue;

        uniqueDecoys.set(authorId, {
          _id: authorId,
          username: author.username,
          defaultAvatarURL: author.defaultAvatarURL || author.avatar || "",
        });

        if (uniqueDecoys.size === 7) {
          break;
        }
      }
    }

    const decoyUsers = Array.from(uniqueDecoys.values());

    if (decoyUsers.length < 7) {
      await interaction.editReply({
        content:
          "Not enough active users found for a proper game. Try a longer time period!",
      });
      return;
    }

    // Fetch guild members to get display names
    const allUserIds = [
      correctUserId,
      ...decoyUsers.map((u: Document) => String(u._id)),
    ];
    const memberPromises = allUserIds.map(async (userId: string) => {
      try {
        const member = await interaction.guild!.members.fetch(userId);
        return { userId, displayName: member.displayName };
      } catch {
        const user =
          userId === correctUserId
            ? { username: correctUsername }
            : decoyUsers.find((u: Record<string, unknown>) => u._id === userId);
        return {
          userId,
          displayName:
            (user as Record<string, string> | undefined)?.username ?? userId,
        };
      }
    });

    const memberData = await Promise.all(memberPromises);
    const userDisplayNames = new Map(
      memberData.map((m: { userId: string; displayName: string }) => [
        m.userId,
        m.displayName,
      ]),
    );

    // Create array of all options and shuffle
    const allOptions: GuessOption[] = [
      {
        userId: correctUserId,
        displayName: userDisplayNames.get(correctUserId) ?? "Unknown",
        isCorrect: true,
      },
      ...decoyUsers.map((u: Document) => ({
        userId: String(u._id),
        displayName: userDisplayNames.get(String(u._id)) ?? "",
        isCorrect: false,
      })),
    ];
    shuffleArray(allOptions);

    // Truncate message if too long
    let displayContent = message.content;
    if (displayContent.length > 500) {
      displayContent = displayContent.substring(0, 497) + "...";
    }

    await playRound(
      interaction,
      {
        content: displayContent,
        createdTimestamp: message.createdTimestamp,
        link: messageLink,
        periodLabel,
      },
      allOptions,
    );
  },
};
