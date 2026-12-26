// ============================================================
// ReplyPreparation — what an accepted message needs before its answer
// ============================================================
// Typing starts, whoever asked is marked as talking to him, and the
// channel's history is fetched. How long that takes differs from message
// to message, so a message takes its place in the queue first
// (IncomingMessages.acceptAndQueueReply) and is prepared there: whoever asked
// first is answered first. The queue and whoever had the message accepted
// wait on the same preparation, which always ends.
// ============================================================

import type { Client, Collection, Message, TextChannel } from "discord.js";
import type { MongoClient } from "mongodb";

import config from "#root/config.ts";
import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import type { ReplyMode } from "#root/services/discord/Addressee.ts";
import { prefetchMessageCaptions } from "#root/services/discord/ConversationExtractor.ts";
import DiscordState from "#root/services/discord/DiscordState.ts";
import type PrepTimings from "#root/services/discord/PrepTimings.ts";
import {
  heldHistory,
  historyFor,
} from "#root/services/discord/ReplyHistory.ts";
import { stopTypingIfChannelIdle } from "#root/services/discord/ReplyQueue.ts";
import { hasRunningTurnIn } from "#root/services/discord/TurnSteering.ts";
import { answerWithin } from "#root/utilities/PromiseMemo.ts";

/**
 * The longest a message is prepared for: an answer from less history costs
 * one person little, a hung request would cost everyone behind it theirs.
 */
const PREPARATION_LIMIT_MS = 30_000;

const CHATTER_ROLE_MS = 60 * 1000;

/** Mark the author as someone talking to him, for a minute. Never throws. */
async function lendChatterRole({ id, member }: Message): Promise<void> {
  const roleId = config.ROLE_ID_BOT_CHATTER as string;
  if (!member) return;
  try {
    await DiscordUtilityService.addRoleToMember(member, roleId);
    setTimeout(
      () => void DiscordUtilityService.removeRoleFromMember(member, roleId),
      CHATTER_ROLE_MS,
    );
  } catch (error: unknown) {
    console.warn(
      `⚠️ [processMessage] No chatter role for ${id}: ${(error as Error).message}`,
    );
  }
}

/**
 * Start typing in the channel. Always restart: an existing entry may hold a
 * dead interval (sendTyping failures self-clear the timer without deleting
 * the entry), and restarting a healthy one is harmless.
 */
async function startTyping(channel: TextChannel): Promise<void> {
  try {
    const running = DiscordState.typingIntervals[channel.id];
    if (running) DiscordUtilityService.clearTypingInterval(running);
    DiscordState.typingIntervals[channel.id] =
      await DiscordUtilityService.startTypingInterval(channel);
  } catch (error: unknown) {
    console.warn(
      `⚠️ [processMessage] Could not start typing: ${(error as Error).message}`,
    );
  }
}

interface HowAccepted {
  replyMode: ReplyMode;
  timings: PrepTimings;
}

async function prepare(
  client: Client,
  localMongo: MongoClient,
  message: Message,
  { replyMode, timings }: HowAccepted,
): Promise<Collection<string, Message>> {
  // The trigger's own captions start now, alongside the history fetch
  // (and any wait in the queue), instead of after them.
  prefetchMessageCaptions(message, localMongo);
  await startTyping(message.channel as TextChannel);

  // LUPOS CHATTER ROLE — for people talking to him, not for the author
  // of a message he chose to chime in on. The role PUT and the history
  // fetch are independent REST calls: they run side by side, and both
  // have finished before the reply is built (as when they ran in turn).
  const chatterRoleGiven =
    replyMode !== "ambient" && message.guildId === config.GUILD_ID_PRIMARY
      ? timings.time("role", () => lendChatterRole(message))
      : null;
  const history = await timings.time("fetch", () =>
    historyFor(client, message),
  );
  await chatterRoleGiven;
  timings.markEnqueued();

  // Deleted meanwhile, it left the queue, and nothing else there will stop
  // the typing that began for it.
  const channelId = message.channel.id;
  if (
    DiscordState.isMessageCancelled(message.id) &&
    !hasRunningTurnIn(channelId)
  ) {
    stopTypingIfChannelIdle(channelId);
  }
  return history;
}

/**
 * Prepare an accepted message's answer. Resolves with its history, in the
 * end with the messages at hand: it never fails, and never takes longer
 * than the limit.
 */
export async function prepareReply(
  client: Client,
  localMongo: MongoClient,
  message: Message,
  how: HowAccepted,
): Promise<Collection<string, Message>> {
  try {
    return await answerWithin(
      PREPARATION_LIMIT_MS,
      prepare(client, localMongo, message, how),
    );
  } catch (error: unknown) {
    console.warn(
      `⚠️ [ReplyPreparation] Answering ${message.id} from the messages at hand: ${(error as Error).message}`,
    );
    return heldHistory(message);
  }
}
