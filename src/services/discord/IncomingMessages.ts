// ============================================================
// IncomingMessages: from a message on Discord to a place in the queue
// ============================================================
// Every message and every edit that newly mentions Lupos comes through
// processMessage. Most of them end at one of its gates; the rest take their
// place in the reply queue (ReplyQueue) and are answered there (ReplyTurn).
// ============================================================

import { ChannelType } from "discord.js";
import type { Client, Message, TextChannel } from "discord.js";
import type { MongoClient } from "mongodb";

import { DISCORD_USERS } from "@rodrigo-barraza/utilities-library/taxonomy";

import channels from "#root/arrays/channels.ts";
import config from "#root/config.ts";
import BotSettingsService from "#root/services/BotSettingsService.ts";
import CensorService from "#root/services/CensorService.ts";
import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import MongoService from "#root/services/MongoService.ts";
import YouTubeService from "#root/services/YouTubeService.ts";
import {
  mentionsBot,
  resolveAddressing,
} from "#root/services/discord/Addressee.ts";
import type {
  AddressingMode,
  ReplyMode,
} from "#root/services/discord/Addressee.ts";
import { agentTurnRateLimiter } from "#root/services/discord/AgentTurnRateLimiter.ts";
import {
  evaluateAmbientInterjection,
  recordAmbientInterjection,
} from "#root/services/discord/AmbientInterjection.ts";
import DiscordState from "#root/services/discord/DiscordState.ts";
import DmInboxService from "#root/services/discord/DmInboxService.ts";
import { deleteIfLaugh } from "#root/services/discord/LaughOnlyMessages.ts";
import { findAnsweredAsk } from "#root/services/discord/LentMessages.ts";
import {
  admitAgentTurn,
  isIgnoredAuthor,
  rejectIfFlaggedContent,
  sendMaintenanceCountdown,
} from "#root/services/discord/MessageGates.ts";
import PrepTimings from "#root/services/discord/PrepTimings.ts";
import { heldHistory } from "#root/services/discord/ReplyHistory.ts";
import { prepareReply } from "#root/services/discord/ReplyPreparation.ts";
import { drainReplyQueue } from "#root/services/discord/ReplyQueue.ts";
import { replyMessage } from "#root/services/discord/ReplyTurn.ts";
import {
  pointsIntoRunningTurn,
  tryFoldIntoRunningTurn,
} from "#root/services/discord/TurnSteering.ts";
import type { SteerableTurn } from "#root/services/discord/TurnSteering.ts";
import utilities from "#root/utilities.ts";
import { isMessageContentWithheld } from "#root/wrappers/DiscordWrapper.ts";

/** Where a message comes from, as far as the gates ask. */
interface MessageOrigin {
  isDirectMessage: boolean;
  /** Lupos wrote it himself. */
  isSelfMessage: boolean;
  isMessageFromBot: boolean;
}

/**
 * Queue, as their own turns, the follow-ups a finished turn took in
 * (TurnSteering) but did not answer — it failed, was abandoned, its reply
 * never posted, or the follow-up only reached it as it ended. They pass
 * the turn allowance then, like any turn (a fold itself is free).
 */
async function requeueUnansweredFolds(
  client: Client,
  localMongo: MongoClient,
  steering: SteerableTurn,
) {
  const queued: Promise<void>[] = [];
  for (const { message, replyMode } of await steering.settle()) {
    if (DiscordState.isMessageCancelled(message.id)) continue;
    console.log(
      `🧵 [DiscordService] Follow-up ${message.id} was not answered by the turn it joined — queueing it as its own turn.`,
    );
    if (!(await admitAgentTurn(message))) continue;
    // Each takes its place at once: the next one is not to wait until this
    // one is answered, behind whatever is asked meanwhile.
    queued.push(
      acceptAndQueueReply(
        client,
        localMongo,
        message,
        "CREATE",
        replyMode,
      ).catch((error: unknown) =>
        console.error(
          `❌ [DiscordService] Could not queue follow-up ${message.id}:`,
          error,
        ),
      ),
    );
  }
  await Promise.all(queued);
}

/**
 * Whether this is a NEW guild message of a member whose laugh-only messages
 * ("lol", "lmao", "haha", …), and laughs with one word ("what lmao"), are
 * deleted as they arrive.
 */
function isFromListedLaugher(
  message: Message,
  actionType: string,
  { isDirectMessage, isMessageFromBot }: MessageOrigin,
): boolean {
  return (
    actionType === "CREATE" &&
    !isDirectMessage &&
    !isMessageFromBot &&
    BotSettingsService.get("USER_IDS_LAUGH_ONLY_DELETED").includes(
      message.author.id,
    )
  );
}

/** How the message counts as talking to Lupos, given how it reads. */
function settleAddressing(
  message: Message,
  actionType: string,
  resolvedAddressing: AddressingMode | null,
  { isSelfMessage, isMessageFromBot }: MessageOrigin,
): AddressingMode | null {
  // Without the MessageContent intent a reply with its ping off arrives
  // with its content withheld (an @-mention still carries it) — Lupos
  // can't read it, so it doesn't count as talking to him.
  // A reply its author makes, under a picture, while their own turn is
  // running ("no, this one") points that turn at it: it counts as a
  // reply to him, so it folds into the turn (or queues) like one.
  const pointing =
    !resolvedAddressing &&
    actionType === "CREATE" &&
    !isSelfMessage &&
    !isMessageFromBot &&
    !isIgnoredAuthor(message) &&
    pointsIntoRunningTurn(message);
  return (resolvedAddressing === "reply" || pointing) &&
    isMessageContentWithheld(message)
    ? null
    : pointing
      ? "reply"
      : resolvedAddressing;
}

/** Log a member's message with what it carries and where it was written. */
function logIncomingMessage(message: Message): void {
  try {
    if (!message.author.bot) {
      const date = utilities.getCombinedDateInformationFromDate(
        message.createdAt.getTime(),
        true,
      );

      let logMessage = `${date}
Message: ${message.cleanContent}`;

      if (message.attachments?.size > 0) {
        logMessage += `\nAttachment Message: ${[...message.attachments.values()].map((att: import("discord.js").Attachment) => att.url).join(", ")}`;
      }

      if (message.stickers?.size > 0) {
        logMessage += `\nSticker Message: ${[...message.stickers.values()].map((sticker: import("discord.js").Sticker) => sticker.name).join(", ")}`;
      }

      if (message.reference && (message.reference.messageId as string)) {
        logMessage += `\nReply Message: Yes, to message ID ${message.reference.messageId as string}`;
      }

      logMessage += `
Guild: ${message.guild?.name}
Channel: #${(message.channel as TextChannel)?.name}
Author: ${utilities.getCombinedNamesFromUserOrMember({ member: message.member, user: message.author })}
URL: ${utilities.getDiscordMessageUrl(message.guild?.id || "", message.channel.id, message.id)}`;

      console.log(logMessage);
    }
  } catch (error: unknown) {
    console.log("Error saving message to MongoDB:", error);
  }
}

/** Let the music player see whether the message is one of its commands. */
async function runJukeboxCommands(
  client: Client,
  message: Message,
): Promise<void> {
  await YouTubeService.searchAndPlay(client, message);
  await YouTubeService.stop(client, message);
  await YouTubeService.next(client, message);
  await YouTubeService.pause(client, message);
  await YouTubeService.resume(client, message);
  await YouTubeService.setVolume(client, message);
}

/** The rest of the way for a message that talks to Lupos. */
async function answerAddressedMessage(
  client: Client,
  localMongo: MongoClient,
  message: Message,
  actionType: string,
  addressing: AddressingMode,
  { isDirectMessage, isSelfMessage, isMessageFromBot }: MessageOrigin,
): Promise<void> {
  // IGNORE MESSAGES FROM BOT ACCOUNTS
  if (isMessageFromBot) {
    return;
  }

  // ASSIGN ROLES TO USERS BASED ON CHANNELS
  for (const channel of channels) {
    if (message.channelId === channel.id) {
      await DiscordUtilityService.addRoleToMember(
        message.member!,
        channel.roleId,
      );
    }
  }

  // IGNORE MESSAGES FROM THE BOT ITSELF
  if (isDirectMessage && isSelfMessage) {
    return;
  }

  // IGNORE MESSAGES FROM SPECIFIC USERS AND USERS WITH SPECIFIC ROLES
  if (isIgnoredAuthor(message)) {
    return;
  }

  if (config.UNDER_MAINTENANCE && message.author.id !== DISCORD_USERS.owner) {
    // Only the owner can interact with Lupos during maintenance
    if (message.guild?.id === config.GUILD_ID_PRIMARY) {
      await sendMaintenanceCountdown(message);
    }
    return;
  }

  // A follow-up to the turn this author has streaming in this channel
  // right now joins that turn instead of waiting behind it (round-2
  // contract §4) — and costs no turn of its own.
  if (
    actionType === "CREATE" &&
    (await tryFoldIntoRunningTurn(message, addressing))
  ) {
    return;
  }

  // Per-user allowance of agent turns (burst + daily; owner exempt)
  if (!(await admitAgentTurn(message))) {
    return;
  }

  await acceptAndQueueReply(
    client,
    localMongo,
    message,
    actionType,
    addressing,
  );
}

/** Take a message through every gate, up to its place in the queue. */
export async function processMessage(
  client: Client,
  {
    localMongo,
  }: {
    mongo: MongoClient;
    localMongo: MongoClient;
  },
  message: Message,
  actionType: string,
) {
  const isDirectMessage = message.channel.type === ChannelType.DM;
  const isSelfMessage = message.author.id === client.user!.id;
  const isMessageFromBot = message.author.bot;
  const isMentioningBot = isDirectMessage || mentionsBot(message, client.user!);
  const origin = { isDirectMessage, isSelfMessage, isMessageFromBot };

  if (message.guildId === (config.GUILD_ID_GROBBULUS as string)) {
    return;
  }

  // A listed member's laugh never reaches the rest of the pipeline.
  // This reads the content; while Discord withholds it, LaughOnlyAutoMod
  // deletes them instead.
  if (
    isFromListedLaugher(message, actionType, origin) &&
    (await deleteIfLaugh(message))
  ) {
    return;
  }

  if (
    BotSettingsService.get("USER_IDS_DISALLOWED").includes(message.author.id)
  ) {
    return;
  }

  // Lupos never converses over DMs — the birthday onboarding prompt
  // (button interactions) is the only DM surface. Incoming DMs are
  // relayed to #dm-inbox in Lupos Logs so replies (e.g. to the invite
  // campaign) are seen; fire-and-forget so a relay hiccup can't block
  // the pipeline.
  if (isDirectMessage) {
    if (!isSelfMessage && !isMessageFromBot && actionType === "CREATE") {
      void DmInboxService.relayDirectMessage(client, message);
    }
    return;
  }

  // Is this message talking TO Lupos — an @-mention, a reply to one of
  // his messages (ping on or off), or his name used vocatively? Bots
  // (himself included) only ever count by mention, as before, and are
  // dropped below either way.
  const resolvedAddressing: AddressingMode | null =
    isSelfMessage || isMessageFromBot
      ? isMentioningBot
        ? "mention"
        : null
      : await resolveAddressing(message, client.user!);
  const addressing = settleAddressing(
    message,
    actionType,
    resolvedAddressing,
    origin,
  );

  // Check for flagged words in message content or replied-to content —
  // on every path that can lead to a reply.
  if (!isSelfMessage && !isMessageFromBot && addressing) {
    if (await rejectIfFlaggedContent(message)) return;
  }

  logIncomingMessage(message);

  if (config.CHANNEL_IDS_JUKEBOX.includes(message.channelId)) {
    await runJukeboxCommands(client, message);
  }

  if (!addressing) {
    // Not talking to Lupos — in an ambient channel he may still chime in.
    await considerAmbientInterjection(client, localMongo, message, actionType);
    return;
  }

  await answerAddressedMessage(
    client,
    localMongo,
    message,
    actionType,
    addressing,
    origin,
  );
}

/**
 * The ambient path: a message nobody addressed to Lupos, in a channel on
 * the CHANNEL_IDS_AMBIENT list, may still get an (uninvited) agent turn.
 * The same gates as every other path come first — bots, ignore lists and
 * roles, maintenance, flagged content, the author's turn allowance — so
 * nothing reaches the classifier (AmbientInterjection) that couldn't be
 * answered anyway. Every "no" is silent: nobody asked him anything.
 */
async function considerAmbientInterjection(
  client: Client,
  localMongo: MongoClient,
  message: Message,
  actionType: string,
) {
  if (actionType !== "CREATE") return;
  if (
    !BotSettingsService.get("CHANNEL_IDS_AMBIENT").includes(message.channelId)
  ) {
    return;
  }
  if (message.author.bot || message.author.id === client.user!.id) return;
  if (isIgnoredAuthor(message)) return;
  if (config.UNDER_MAINTENANCE) return;
  if (CensorService.containsFlaggedWords(message.content || "")) return;
  if (agentTurnRateLimiter.check(message.author.id)) return;

  const verdict = await evaluateAmbientInterjection(message, client.user!.id);
  if (!verdict.interject) return;
  if (DiscordState.isMessageCancelled(message.id)) return;
  if (agentTurnRateLimiter.consume(message.author.id)) return;
  recordAmbientInterjection(message.channelId);
  console.log(
    `🌙 [processMessage] Chiming in unaddressed on ${message.id} in #${(message.channel as TextChannel)?.name} (score ${verdict.score}).`,
  );
  await acceptAndQueueReply(client, localMongo, message, actionType, "ambient");
}

/**
 * The tail every reply path shares once a message has passed its gates:
 * record it as taken, give it its place in the single global reply queue
 * and prepare its answer there (draining the queue if nothing else is).
 */
async function acceptAndQueueReply(
  client: Client,
  localMongo: MongoClient,
  message: Message,
  actionType: string,
  replyMode: ReplyMode,
) {
  // Every gate passed — this message gets a reply. Recording it here,
  // before the history fetch, closes the window in which an edit made
  // while the reply is still being generated queued a second one.
  DiscordState.markAcceptedForReply(message.id);
  const timings = new PrepTimings(message.createdTimestamp);
  const prepared = prepareReply(client, localMongo, message, {
    replyMode,
    timings,
  });
  DiscordState.queuedData.push({
    message,
    recentMessages: heldHistory(message),
    prepared,
    actionType: actionType || "",
    replyMode,
    timings,
  });

  await drainReplyQueue({
    answer: (queued, steering) => replyMessage(queued, localMongo, steering),
    settle: (steering) => requeueUnansweredFolds(client, localMongo, steering),
  });
  // Another drain may still have it before it.
  await prepared;
}

/**
 * Someone just showed Lupos a message he couldn't read ("Show Lupos").
 * If they had asked him about it moments ago and he answered without
 * seeing it (findAnsweredAsk), that ask goes through the gates again, now
 * that he can see what it replies to. Returns whether the ask was taken
 * up again; its turn runs in the background.
 */
export async function reanswerAfterShow(
  client: Client,
  shown: Message,
  askerId: string,
): Promise<boolean> {
  const localMongo = MongoService.getClient("local");
  const lupos = client.user;
  if (!localMongo || !lupos) return false;
  const recent = await DiscordUtilityService.fetchMessages(
    client,
    shown.channelId,
    { limit: 100 },
  );
  if (!recent) return false;
  const ask = findAnsweredAsk(recent.values(), {
    shownId: shown.id,
    askerId,
    luposId: lupos.id,
  });
  if (!ask) return false;
  console.log(
    `👀 [DiscordService] ${ask.author.username} showed Lupos message ${shown.id} — taking up their ask ${ask.id} again.`,
  );
  void processMessage(
    client,
    { mongo: localMongo, localMongo },
    ask,
    "UPDATE",
  ).catch((error: unknown) =>
    console.error(
      `❌ [DiscordService] Answering ask ${ask.id} again failed:`,
      error,
    ),
  );
  return true;
}
