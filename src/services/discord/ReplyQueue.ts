// ============================================================
// ReplyQueue — one answer at a time, and what happens when one fails
// ============================================================
// Every accepted message is answered in turn from one queue. A turn that
// throws must leave nothing behind: no typing indicator, no "Reading…"
// presence, and nobody waiting for an answer that will never come.
// ============================================================

import type { Message } from "discord.js";

import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import { AgentStatusTracker } from "#root/services/discord/AgentStatusTracker.ts";
import ChannelSessionCache from "#root/services/discord/ChannelSessionCache.ts";
import DiscordState from "#root/services/discord/DiscordState.ts";
import type { QueuedMessageData } from "#root/services/discord/DiscordState.ts";
import { NO_PING } from "#root/services/discord/ReplyDelivery.ts";
import { catchUp } from "#root/services/discord/ReplyHistory.ts";
import { openSteerableTurn } from "#root/services/discord/TurnSteering.ts";
import type { SteerableTurn } from "#root/services/discord/TurnSteering.ts";
import { answerWithin } from "#root/utilities/PromiseMemo.ts";
import TemporalHelpers from "#root/utilities/TemporalHelpers.ts";

/**
 * The longest a turn is waited for once it is up: an answer from less
 * history costs one person little, a hung request would cost everyone
 * behind it their answer.
 */
const PREPARATION_LIMIT_MS = 30_000;

/** What whoever asked reads when no answer is coming. */
export const FAILURE_LINE =
  "Something broke before I could answer. Ask me again.";

/** Stop the channel's typing indicator (no-op when none is running). */
function stopTyping(channelId: string): void {
  const interval = DiscordState.typingIntervals[channelId];
  if (!interval) return;
  DiscordUtilityService.clearTypingInterval(interval);
  delete DiscordState.typingIntervals[channelId];
}

/** Stop the channel's typing indicator unless another reply for it is queued. */
export function stopTypingIfChannelIdle(channelId: string): void {
  const waiting = DiscordState.queuedData.some(
    ({ message }) => message?.channel?.id === channelId,
  );
  if (!waiting) stopTyping(channelId);
}

/**
 * Tell whoever asked that no answer is coming, and let go of the message:
 * an edit of it may ask again.
 */
export async function reportFailure(message: Message): Promise<void> {
  DiscordState.forgetAcceptedForReply(message.id);
  await message.reply({ content: FAILURE_LINE, ...NO_PING });
  DiscordState.lastMessageSentTime = TemporalHelpers.nowISO();
}

/** Clean up after a turn that threw. Never throws itself. */
async function cleanUpAfter(
  { message, replyMode }: QueuedMessageData,
  steering: SteerableTurn | null,
): Promise<void> {
  AgentStatusTracker.failUnfinished();
  stopTyping(message.channel.id);
  // Answered before it broke: only the bookkeeping after it was lost.
  if (steering?.delivered) return;
  ChannelSessionCache.invalidate(message.channel.id);
  // Nobody asked for an ambient turn, and a deleted message wants none.
  if (replyMode === "ambient" || DiscordState.isMessageCancelled(message.id)) {
    DiscordState.forgetAcceptedForReply(message.id);
    return;
  }
  await reportFailure(message).catch((error: unknown) =>
    console.warn(
      `❌ [ReplyQueue] Could not say that ${message.id} got no answer: ${String(error)}`,
    ),
  );
}

/** Wait for a queued turn's history. Never throws: some is held already. */
async function finishPreparing(queued: QueuedMessageData): Promise<void> {
  if (!queued.prepared) return;
  try {
    queued.recentMessages = await answerWithin(
      PREPARATION_LIMIT_MS,
      queued.prepared,
    );
  } catch (error: unknown) {
    console.warn(
      `⚠️ [ReplyQueue] Answering ${queued.message.id} from the messages at hand: ${(error as Error).message}`,
    );
  }
}

/**
 * Answer what is queued, one message at a time, until nothing is left. A
 * call while another is draining returns at once: its message is taken by
 * that one.
 */
export async function drainReplyQueue({
  answer,
  settle,
}: {
  answer: (
    queued: QueuedMessageData,
    steering: SteerableTurn | null,
  ) => Promise<void>;
  /** Queue what the turn took in but did not answer, however it ended. */
  settle: (steering: SteerableTurn) => Promise<void>;
}): Promise<void> {
  if (DiscordState.isProcessingQueue) return;
  DiscordState.isProcessingQueue = true;
  // Stamped at the start and after every item, so HeartbeatService can
  // tell a hung reply from a queue that starts after a long idle stretch.
  DiscordState.lastQueueActivityAtMs = Date.now();
  try {
    let queued: QueuedMessageData | undefined;
    while ((queued = DiscordState.queuedData.shift())) {
      // Follow-ups by this author in this channel may join the turn while
      // it streams (TurnSteering). Ambient turns take none.
      const steering =
        queued.replyMode === "ambient"
          ? null
          : openSteerableTurn(queued.message);
      try {
        await finishPreparing(queued);
        catchUp(queued);
        await answer(queued, steering);
      } catch (error: unknown) {
        console.error(
          `❌ [ReplyQueue] The turn for ${queued.message.id} failed — the queue goes on:\n`,
          error,
        );
        await cleanUpAfter(queued, steering);
      } finally {
        if (steering) void settle(steering);
      }
      DiscordState.lastQueueActivityAtMs = Date.now();
      stopTypingIfChannelIdle(queued.message.channel.id);
    }
  } finally {
    DiscordState.isProcessingQueue = false;
  }
}
