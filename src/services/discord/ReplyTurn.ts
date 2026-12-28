// ============================================================
// ReplyTurn: one queued message, from its history to its answer
// ============================================================
// The queue (ReplyQueue) runs one turn at a time. A turn reads the
// conversation, has the reply generated, and ends in one of a few ways: a
// posted reply, a reaction alone, silence, or word that it failed. The
// message may be deleted at any point, so that is asked after each wait.
// ============================================================

import type {
  Client,
  Guild,
  GuildMember,
  Message,
  TextChannel,
} from "discord.js";
import type { MongoClient } from "mongodb";

import LogFormatter from "#root/formatters/LogFormatter.ts";
import {
  formatEmotionDetail,
  formatMoodStatusLine,
  type PrismSomaticSnapshot,
} from "#root/formatters/SomaticStatsFormatter.ts";
import AIService from "#root/services/AIService.ts";
import CurrentService from "#root/services/CurrentService.ts";
import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import PrismService from "#root/services/PrismService.ts";
import type { ReplyMode } from "#root/services/discord/Addressee.ts";
import { AgentStatusTracker } from "#root/services/discord/AgentStatusTracker.ts";
import { AMBIENT_LIMITS } from "#root/services/discord/AmbientInterjection.ts";
import ChannelSessionCache from "#root/services/discord/ChannelSessionCache.ts";
import { extractContentFromMessages } from "#root/services/discord/ConversationExtractor.ts";
import type { ExtractContentOptions } from "#root/services/discord/ConversationExtractor.ts";
import DiscordState from "#root/services/discord/DiscordState.ts";
import {
  deliveryTargetOf,
  isContextAsk,
} from "#root/services/discord/ContextAsk.ts";
import { applyLends } from "#root/services/discord/LentMessages.ts";
import PrepTimings from "#root/services/discord/PrepTimings.ts";
import {
  buildAndGenerateReply,
  prefetchRepliedImageCaption,
} from "#root/services/discord/PromptBuilder.ts";
import { confirmReactionOnly } from "#root/services/discord/ReactionOnlyReply.ts";
import {
  keepPostedPicture,
  recordReplyMetrics,
  recordSessionReplyPosts,
  rememberConversation,
} from "#root/services/discord/ReplyBookkeeping.ts";
import { replyChunks } from "#root/services/discord/ReplyChunks.ts";
import { NO_PING } from "#root/services/discord/ReplyDelivery.ts";
import { MESSAGE_MAX_CHARS } from "#root/services/discord/ReplyMedia.ts";
import {
  reportFailure,
  stopTypingIfChannelIdle,
} from "#root/services/discord/ReplyQueue.ts";
import { isTargetGone } from "#root/services/discord/ReplySender.ts";
import type { SteerableTurn } from "#root/services/discord/TurnSteering.ts";
import { noticeLooks } from "#root/services/looks/LookNoticing.ts";
import { lookReceiptFor } from "#root/services/looks/LookReceipt.ts";
import { closeLookTurn, openLookTurn } from "#root/services/looks/LookTurns.ts";
import utilities from "#root/utilities.ts";
import TemporalHelpers from "#root/utilities/TemporalHelpers.ts";
import { traceIdOf } from "#root/utilities/traceIds.ts";

/** What the queue hands over: a message and the history it is answered from. */
interface QueuedReply {
  message: Message;
  recentMessages: import("discord.js").Collection<string, Message>;
  actionType?: string;
  replyMode?: ReplyMode;
  timings?: PrepTimings;
}

/** What every step of one turn works with. */
interface ReplyTurn {
  queued: QueuedReply;
  message: Message;
  localMongo: MongoClient;
  steering: SteerableTurn | null;
  replyMode: ReplyMode;
  timings: PrepTimings;
  statusTracker: AgentStatusTracker;
  channelId: string;
  /** When the turn began, on the clock of `performance.now()`. */
  startedAt: number;
  /** Where it was asked, as it was when the turn began; null in a DM. */
  guild: Guild | null;
  /** Who asked and where, for the logs; the last two are null in a DM. */
  askedBy: string;
  combinedGuildInformation: string | null;
  combinedChannelInformation: string | null;
}

type Extracted = Awaited<ReturnType<typeof extractContentFromMessages>>;
type GeneratedReply = Awaited<ReturnType<typeof buildAndGenerateReply>>;

type PiggybackPlan = Extract<
  ReturnType<typeof ChannelSessionCache.planFor>,
  { mode: "piggyback" }
>;

/** The conversation a reply is written from, and where it was read from. */
interface TurnHistory {
  conversation: Extracted["conversation"];
  extracted: Extracted;
  piggybackPlan: PiggybackPlan | null;
}

/** Whether there is nothing left to answer by the time the turn starts. */
function isPastAnswering(message: Message, replyMode: ReplyMode): boolean {
  // Check if message was deleted before we start processing
  if (DiscordState.isMessageCancelled(message.id)) {
    console.log(
      `🗑️ [DiscordService] Message ${message.id} was deleted before processing started, skipping.`,
    );
    return true;
  }

  // An uninvited interjection that sat in the reply queue behind other
  // turns has missed its moment — drop it rather than answer stale chat.
  if (
    replyMode === "ambient" &&
    Date.now() - message.createdTimestamp > AMBIENT_LIMITS.maxQueueDelayMs
  ) {
    console.log(
      `🌙 [DiscordService] Dropped ambient turn for ${message.id} — waited too long in the queue.`,
    );
    return true;
  }
  return false;
}

/**
 * Live presence statuses for the whole reply lifecycle — "Reading…",
 * "Thinking…", tool-by-tool progress, then a recap that yields
 * to his current mood after a few seconds.
 */
function trackStatus(client: Client): AgentStatusTracker {
  return new AgentStatusTracker({
    pushStatus: (status) =>
      DiscordUtilityService.setUserActivity(client, status),
    fetchIdleStatus: async () => {
      const snapshot =
        (await PrismService.getSomaticSnapshot()) as unknown as PrismSomaticSnapshot;
      if (!snapshot?.emotion) return null;
      return formatMoodStatusLine(formatEmotionDetail(snapshot.emotion));
    },
  });
}

/** Put the turn together and log what it answers. */
function openTurn(
  asked: Pick<
    ReplyTurn,
    "queued" | "localMongo" | "steering" | "replyMode" | "timings" | "askedBy"
  >,
): ReplyTurn {
  const { message, actionType } = asked.queued;
  const { guild, channel } = message;
  const statusTracker = trackStatus(message.client);
  const startedAt = performance.now();

  let combinedGuildInformation: string | null = null;
  let combinedChannelInformation: string | null = null;
  if (guild) {
    combinedGuildInformation =
      utilities.getCombinedGuildInformationFromGuild(guild) || null;
    combinedChannelInformation =
      utilities.getCombinedChannelInformationFromChannel(
        channel as TextChannel,
      ) || null;
    console.log(
      ...LogFormatter.receivedGuildMessage(message, actionType || ""),
    );
  } else {
    console.log(
      ...LogFormatter.receivedDirectMessage(message, actionType || ""),
    );
  }

  return {
    ...asked,
    message,
    guild,
    statusTracker,
    channelId: channel.id,
    startedAt,
    combinedGuildInformation,
    combinedChannelInformation,
  };
}

/** The lines of a failure's log that say who asked and where. */
function whoAndWhere({
  message,
  guild,
  channelId,
  askedBy,
  combinedGuildInformation,
  combinedChannelInformation,
}: ReplyTurn): string[] {
  return [
    askedBy,
    combinedGuildInformation
      ? `Guild: ${combinedGuildInformation}`
      : "Direct Message",
    combinedChannelInformation ? `Channel: ${combinedChannelInformation}` : "",
    combinedGuildInformation && combinedChannelInformation
      ? `URL: ${utilities.getDiscordMessageUrl(guild?.id || "", channelId, message.id)}`
      : "",
  ];
}

// Emoji reactions are no longer pre-generated here — the agent reacts
// autonomously via the react_to_discord_message tool (message ids ride
// in the <discord-message> envelopes).

// Image detection is no longer needed — the agent decides autonomously
// whether to generate images via the generate_image tool.

/**
 * Extract content from recent messages — either the full heuristic
 * window (rebaseline) or only the slice newer than the piggyback
 * session's watermark, so the frozen history keeps its exact bytes
 * and the provider's prompt cache stays warm across rapid triggers.
 */
async function readHistory({
  queued,
  message,
  localMongo,
  timings,
  channelId,
}: ReplyTurn): Promise<TurnHistory> {
  const heuristicWindowSize =
    await AIService.generateTextDetermineHowManyMessagesToFetch(
      message.content,
      message,
      "",
    );
  const sessionPlan = ChannelSessionCache.planFor({
    channelId,
    recentMessageIds: [...queued.recentMessages.keys()],
    windowSize: heuristicWindowSize,
  });
  const piggybackPlan = sessionPlan.mode === "piggyback" ? sessionPlan : null;
  if (!piggybackPlan) {
    console.log(
      `🧩 [DiscordService] Session rebaseline for channel ${channelId}: ${sessionPlan.mode === "rebaseline" ? sessionPlan.reason : ""}`,
    );
  }
  const extractOptions: ExtractContentOptions = {
    ...(piggybackPlan
      ? {
          afterId: piggybackPlan.session.watermarkId,
          skipMessageIds: piggybackPlan.skipIds,
          extraInContextIds: piggybackPlan.session.messageIds,
        }
      : { windowSize: heuristicWindowSize }),
    // The replied-to image's caption the prompt will need runs alongside
    // the history extraction instead of after it.
    onWindowSelected: (windowMessages) =>
      prefetchRepliedImageCaption({
        message,
        recentMessages: queued.recentMessages,
        extractedMessageIds: new Set(
          windowMessages.map((windowMessage) => windowMessage.id),
        ),
        localMongo,
      }),
    timings,
  };

  const extracted = await timings.time("extract", () =>
    extractContentFromMessages(queued, localMongo, extractOptions),
  );

  const conversation = piggybackPlan
    ? [...piggybackPlan.session.frozenConversation, ...extracted.conversation]
    : extracted.conversation;
  return { conversation, extracted, piggybackPlan };
}

/** Have the reply to the conversation generated. */
function generateReply(
  turn: ReplyTurn,
  { conversation, extracted, piggybackPlan }: TurnHistory,
): Promise<GeneratedReply> {
  const { queued, localMongo, statusTracker, replyMode, steering, timings } =
    turn;
  return buildAndGenerateReply({
    conversation: conversation as unknown as Record<string, unknown>[],
    memberMentionsCollection: extracted.memberMentionsCollection,
    messagesEmojisCollection: extracted.messagesEmojisCollection,
    messagesImagesCollection: extracted.messagesImagesCollection,
    participantsAvatarsCollection:
      extracted.participantsAvatarsCollection as import("discord.js").Collection<
        string,
        string
      >,
    participantsCollection:
      extracted.participantsCollection as unknown as import("discord.js").Collection<
        string,
        GuildMember | import("discord.js").User | { id: string }
      >,
    participantsMembersCollection: extracted.participantsMembersCollection,
    participantsUsersCollection: extracted.participantsUsersCollection,
    queuedDatum: queued,
    userMentionsCollection: extracted.userMentionsCollection,
    localMongo,
    statusTracker,
    session: {
      channelId: turn.channelId,
      piggyback: !!piggybackPlan,
      representedMessageIds: extracted.representedMessageIds,
      cumulativeParticipantUserIds:
        piggybackPlan?.session.participantUserIds ?? [],
    },
    replyMode,
    ...(steering && { steering }),
    timings,
  });
}

/**
 * Addressed, and his reaction was the whole answer: no words, but the
 * reaction must be there for the person who asked (ReactionOnlyReply).
 */
async function endWithReaction(
  { message, steering, statusTracker, localMongo, channelId }: ReplyTurn,
  { spent }: GeneratedReply,
): Promise<void> {
  let delivered = false;
  try {
    const outcome = await confirmReactionOnly(message);
    if (outcome !== "reacted") {
      console.warn(
        `🫡 [DiscordService] Reaction-only answer to ${message.id} had no reaction on it: ${outcome}.`,
      );
    }
    // Delivered only when the member can see it: his reaction is
    // there, or the fallback went out. A deleted message or a check
    // that could not be made answers no one, so folded follow-ups are
    // handed back to be answered on their own.
    delivered = outcome === "reacted" || outcome.startsWith("fallback");
  } catch (error: unknown) {
    console.warn(
      `❌ [DiscordService] Reaction-only answer to ${message.id} could not be shown: ${String(error)}`,
    );
    statusTracker.finishError();
  }
  if (delivered) {
    if (steering) steering.delivered = true;
    statusTracker.finishSuccess();
    void recordReplyMetrics(localMongo, message, spent);
  } else {
    statusTracker.finishCancelled();
  }
  stopTypingIfChannelIdle(channelId);
  CurrentService.clearTraceId();
}

/** Addressed, but nothing came of it: say so to whoever asked. */
async function endWithNothing(turn: ReplyTurn): Promise<void> {
  // The committed session expects this turn's reply to exist in the
  // channel — without one, the frozen history would drift from Discord.
  ChannelSessionCache.invalidate(turn.channelId);
  turn.statusTracker.finishError();
  await reportFailure(turn.message);

  console.error(
    [
      "❌ [DiscordService:replyMessage] NO RESPONSE GENERATED",
      ...whoAndWhere(turn),
    ].join("\n"),
  );
}

/** Post the reply. Returns false when the message it answers is gone. */
async function postReply(
  turn: ReplyTurn,
  reply: GeneratedReply,
): Promise<boolean> {
  const { message, localMongo, steering, statusTracker, channelId } = turn;
  try {
    await message.fetch();

    const { sentMessages } = await DiscordUtilityService.sendMessageInChunks(
      "reply",
      message,
      reply.generatedText,
      reply.image as Buffer | null,
      // The generate_image prompt names the attachment, so a later rebuild
      // of the context can say what the picture shows.
      reply.imagePrompt ?? null,
      reply.audioRef,
      reply.videoUrl,
      reply.imageUrl,
      { ambient: turn.replyMode === "ambient" },
    );
    if (steering) steering.delivered = true;
    recordSessionReplyPosts(channelId, sentMessages);
    keepPostedPicture(localMongo, sentMessages, reply);
    // Reply landed — replace the live status with the persistent recap.
    statusTracker.finishSuccess();
    return true;
  } catch (error: unknown) {
    // Still there, so whoever asked is told (ReplyQueue).
    if (!isTargetGone(error)) throw error;
    ChannelSessionCache.invalidate(channelId);
    statusTracker.finishError();
    console.warn(
      [
        `❌ [DiscordService:replyMessage] MESSAGE GONE: ${error}`,
        ...whoAndWhere(turn),
      ].join("\n    "),
    );
    return false;
  }
}

/** Everything that follows a posted reply. */
function closeAnsweredTurn(
  { queued, message, guild, localMongo, startedAt }: ReplyTurn,
  { conversation, extracted }: TurnHistory,
  { generatedText, spent }: GeneratedReply,
): void {
  DiscordState.lastMessageSentTime = TemporalHelpers.nowISO();
  CurrentService.setEndTime(Date.now());

  rememberConversation(message, conversation, extracted);
  noticeLooks(message, queued.recentMessages).catch((error: unknown) =>
    console.warn(
      `🪞 [DiscordService] No looks noticed around ${message.id}: ${(error as Error)?.message ?? error}`,
    ),
  );

  const duration = performance.now() - startedAt;
  if (guild) {
    console.log(
      ...LogFormatter.replyGuildMessageSuccess(
        message,
        generatedText || "",
        duration,
      ),
    );
  } else {
    console.log(
      ...LogFormatter.replyDirectMessageSuccess(
        message,
        generatedText || "",
        duration,
      ),
    );
  }

  void recordReplyMetrics(localMongo, message, spent);
  CurrentService.clearTraceId();
}

/** The receipt on its own, when no words of his can carry it. */
async function postReceipt(message: Message, receipt: string): Promise<void> {
  try {
    for (const content of replyChunks(receipt, MESSAGE_MAX_CHARS)) {
      await deliveryTargetOf(message).reply({
        content,
        failIfNotExists: false,
        ...NO_PING,
      });
    }
  } catch (error: unknown) {
    console.warn(
      `🪞 [DiscordService] The look receipt for ${message.id} was not posted: ${(error as Error)?.message ?? error}`,
    );
  }
}

/** Bring a generated reply to the channel, or end the turn without one. */
async function deliver(
  turn: ReplyTurn,
  history: TurnHistory,
  reply: GeneratedReply,
): Promise<void> {
  const { message, replyMode, statusTracker, channelId } = turn;

  // Deleted while the reply was generated (an abandoned agent turn comes
  // back empty) — checked before the empty-reply fallback, which would
  // otherwise report a failure to a message that is gone.
  if (DiscordState.isMessageCancelled(message.id)) {
    console.log(
      `🗑️ [DiscordService] Message ${message.id} was deleted during reply generation, not sending reply.`,
    );
    ChannelSessionCache.invalidate(channelId);
    statusTracker.finishCancelled();
    return;
  }

  const nothingToPost =
    !reply.generatedText &&
    !reply.image &&
    !reply.audioRef &&
    !reply.videoUrl &&
    !reply.imageUrl;

  // What the turn did to anyone's look, however it ended: read from the
  // database, so a turn that broke off still says what was kept.
  const receipt =
    replyMode === "ambient" ? null : await lookReceiptFor(message.id);

  if (reply.reactionOnly) {
    await endWithReaction(turn, reply);
    if (receipt) await postReceipt(message, receipt);
    return;
  }

  // Unaddressed and he chose silence ([[pass]]): post nothing, leave the
  // channel session as it was (PromptBuilder skipped the commit), and
  // stop typing unless another reply for this channel is queued. An
  // ambient turn that failed or came back empty is silent too — the
  // failure line below is for people who actually asked him something.
  if (reply.passed || (replyMode === "ambient" && nothingToPost)) {
    if (!reply.passed) ChannelSessionCache.invalidate(channelId);
    statusTracker.finishCancelled();
    stopTypingIfChannelIdle(channelId);
    CurrentService.clearTraceId();
    if (receipt) await postReceipt(message, receipt);
    return;
  }

  if (nothingToPost) {
    await endWithNothing(turn);
    if (receipt) await postReceipt(message, receipt);
    return;
  }
  const posted = receipt
    ? {
        ...reply,
        generatedText: [reply.generatedText, receipt]
          .filter(Boolean)
          .join("\n"),
      }
    : reply;
  if (await postReply(turn, posted)) closeAnsweredTurn(turn, history, reply);
}

/** Answer one queued message. */
export async function replyMessage(
  queued: QueuedReply,
  localMongo: MongoClient,
  steering: SteerableTurn | null = null,
): Promise<void> {
  const { message } = queued;
  // Messages someone showed him ("Show Lupos") read as they were shown.
  // Applied as the turn starts, so a message shown while it queued counts.
  applyLends(queued.recentMessages);
  const timings = queued.timings ?? new PrepTimings(message.createdTimestamp);
  timings.recordQueueWait();
  const replyMode = queued.replyMode ?? "mention";
  const { member, author: user } = message;
  const combinedNames = utilities.getCombinedNamesFromUserOrMember({
    member,
    user,
  });

  CurrentService.setUser(user);
  CurrentService.setMessage(message);
  CurrentService.setStartTime(Date.now());
  CurrentService.setTraceId(traceIdOf(message));

  if (isPastAnswering(message, replyMode)) return;

  const turn = openTurn({
    queued,
    localMongo,
    steering,
    replyMode,
    timings,
    askedBy: member ? `Member: ${combinedNames}` : `User: ${combinedNames}`,
  });
  const history = await readHistory(turn);

  // Check if message was deleted during content extraction
  if (DiscordState.isMessageCancelled(message.id)) {
    console.log(
      `🗑️ [DiscordService] Message ${message.id} was deleted during content extraction, aborting.`,
    );
    turn.statusTracker.finishCancelled();
    stopTypingIfChannelIdle(turn.channelId);
    CurrentService.clearTraceId();
    return;
  }

  // A right-click ask was never posted, so no look changes by it.
  if (replyMode !== "ambient" && !isContextAsk(message)) {
    openLookTurn(message, () => steering?.readFollowUps() ?? []);
  }
  try {
    await deliver(turn, history, await generateReply(turn, history));
  } finally {
    closeLookTurn(message.id);
  }
}
