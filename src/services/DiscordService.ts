import { confirmReactionOnly } from "#root/services/discord/ReactionOnlyReply.ts";
import {
  type ImageRules,
  recordImageRules,
} from "#root/services/discord/ImageRules.ts";
import { NO_PING } from "#root/services/discord/ReplyDelivery.ts";
import BotSettingsService from "#root/services/BotSettingsService.ts";
import TemporalHelpers from "#root/utilities/TemporalHelpers.ts";
import { Collection, ChannelType, EmbedBuilder } from "discord.js";
import type {
  Message,
  Client,
  GuildMember,
  User,
  Presence,
  VoiceState,
  MessageReaction,
  PartialMessageReaction,
  PartialMessage,
  Interaction,
  ChatInputCommandInteraction,
  MessageContextMenuCommandInteraction,
  Guild,
  TextChannel,
  Collection as DiscordCollection,
} from "discord.js";

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import config from "#root/config.ts";

import {
  DISCORD_GUILDS,
  DISCORD_USERS,
} from "@rodrigo-barraza/utilities-library/taxonomy";

import channels from "#root/arrays/channels.ts";

import DiscordWrapper, {
  isMessageContentWithheld,
} from "#root/wrappers/DiscordWrapper.ts";
import YouTubeService from "#root/services/YouTubeService.ts";
import MongoService from "#root/services/MongoService.ts";
import PrismService from "#root/services/PrismService.ts";
import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import type { ChatMessage } from "#root/services/AIService.ts";
import CurrentService from "#root/services/CurrentService.ts";

import BirthdayJob from "#root/jobs/scheduled/BirthdayJob.ts";
import ActivityRoleAssignmentJob from "#root/jobs/scheduled/ActivityRoleAssignmentJob.ts";

import PermanentTimeOutJob from "#root/jobs/scheduled/PermanentTimeOutJob.ts";
import RandomTagJob from "#root/jobs/scheduled/RandomTagJob.ts";
import ServerIconJob from "#root/jobs/scheduled/ServerIconJob.ts";
import CountdownIconJob from "#root/jobs/scheduled/CountdownIconJob.ts";
import EventReactJob from "#root/jobs/event-driven/ReactJob.ts";
import { reconcileInterruptedGames } from "#root/commands/utility/deathroll/persistence.ts";
import ActivityGold from "#root/commands/utility/gold/activityGold.ts";
import { reconcileInterruptedRoyales } from "#root/commands/utility/deathroll/royalePersistence.ts";
import { reconcileInterruptedHeists } from "#root/commands/utility/heist/heistPersistence.ts";

import utilities from "#root/utilities.ts";
import type { TransformedPrismResponse } from "#root/types/prism.ts";
// EXTRACTED MODULES (Phase 1 decomposition)
import DeletedMessageLogger from "#root/services/discord/DeletedMessageLogger.ts";
import DiscordState from "#root/services/discord/DiscordState.ts";
import type { QueuedMessageData } from "#root/services/discord/DiscordState.ts";
import ButtonRouter from "#root/services/discord/ButtonRouter.ts";
import DmInboxService from "#root/services/discord/DmInboxService.ts";
import {
  extractContentFromMessages,
  prefetchMessageCaptions,
} from "#root/services/discord/ConversationExtractor.ts";
import type { ExtractContentOptions } from "#root/services/discord/ConversationExtractor.ts";
import ChannelSessionCache from "#root/services/discord/ChannelSessionCache.ts";
import AIService from "#root/services/AIService.ts";
import { buildMessageAnnotation } from "#root/services/discord/MessageEnvelope.ts";
import type { AttachmentPart } from "#root/services/discord/MessageEnvelope.ts";
import {
  buildAndGenerateReply,
  prefetchRepliedImageCaption,
  prefetchTriggerReferenceCaptions,
} from "#root/services/discord/PromptBuilder.ts";
import PrepTimings from "#root/services/discord/PrepTimings.ts";
import { AgentStatusTracker } from "#root/services/discord/AgentStatusTracker.ts";
import { resolveAddressing } from "#root/services/discord/Addressee.ts";
import type {
  AddressingMode,
  ReplyMode,
} from "#root/services/discord/Addressee.ts";
import {
  agentTurnRateLimiter,
  RATE_LIMITED_REACTION,
} from "#root/services/discord/AgentTurnRateLimiter.ts";
import {
  AMBIENT_LIMITS,
  evaluateAmbientInterjection,
  recordAmbientInterjection,
} from "#root/services/discord/AmbientInterjection.ts";
import {
  buildMemoryParticipants,
  isVisibleToEveryone,
} from "#root/services/discord/MemoryExtraction.ts";
import {
  openSteerableTurn,
  tryFoldIntoRunningTurn,
  pointsIntoRunningTurn,
  noteMessageChanged,
} from "#root/services/discord/TurnSteering.ts";
import type { SteerableTurn } from "#root/services/discord/TurnSteering.ts";
import {
  formatEmotionDetail,
  formatMoodStatusLine,
  type PrismSomaticSnapshot,
} from "#root/formatters/SomaticStatsFormatter.ts";
import {
  luposOnReadyDeleteNewAccounts,
  luposOnReadyPurgeYoungAccounts,
  luposOnReadySweepForbiddenCombo,
  revokeRoleFromAllMembers,
} from "#root/services/discord/ModerationSweeps.ts";
// Importing BirthdayOnboarding also registers its "birthday-month-" button handler
import BirthdayOnboarding from "#root/services/discord/BirthdayOnboarding.ts";
import { luposOnChannelCreate } from "#root/services/discord/OnboardingDefaults.ts";
// Importing RolePicker also registers its "pick-role-" button handler
// with ButtonRouter at module load.
import { generateRolesEmbedMessage } from "#root/services/discord/RolePicker.ts";
import BoundedMap from "#root/utilities/BoundedMap.ts";
import { commandFor, isMessageCommand } from "#root/commands/types.ts";
import type { RegisteredCommand } from "#root/commands/types.ts";
import ReactionHighlights from "#root/services/discord/ReactionHighlights.ts";
import PresenceTracker from "#root/services/discord/PresenceTracker.ts";
import { deleteIfLaugh } from "#root/services/discord/LaughOnlyMessages.ts";
import LaughOnlyAutoMod from "#root/services/discord/LaughOnlyAutoMod.ts";
import {
  applyLends,
  findAnsweredAsk,
  forgetLendIfEdited,
  withLentContent,
} from "#root/services/discord/LentMessages.ts";

import LogFormatter from "#root/formatters/LogFormatter.ts";

import {
  APRIL_FOOLS_MODE,
  EXPLOSION_GIFS,
  YOUTUBE_BUTTON_ACTIONS,
  MONGO_DB_NAME,
} from "#root/constants.ts";
import { ensureGameActivityIndexes } from "#root/services/discord/GameActivityIndexes.ts";
import CensorService from "#root/services/CensorService.ts";
import {
  kickIfTooNew,
  kickIfForbiddenCombo,
} from "#root/services/AccountGuardService.ts";

const args = process.argv.slice(2);
const mode = args.find((arg: string) => arg.startsWith("mode="))?.split("=")[1];

/**
 * Session bookkeeping after the bot's reply lands in Discord: mark the
 * posted message ids as already-represented (the frozen assistant turn
 * carries their raw text), and freeze a <message-annotation> turn for
 * any posted media so its URL handles stay reachable for follow-up
 * tool chains (rotate/trim/remix) without re-processing the message.
 */
/**
 * Keep the in-world rules of the picture this reply posted, keyed to the
 * message that carries it. Fire-and-forget: a failed write loses the
 * rules of one picture, never the reply.
 */
function keepPostedImageRules(
  mongo: import("mongodb").MongoClient,
  sentMessages: Message[],
  rules: ImageRules | null,
  imageBytes: Buffer | null,
  parentMessageIds: string[],
): void {
  if (!rules) return;
  const carrier = sentMessages.find((sentMessage) =>
    sentMessage.attachments?.some((attachment) =>
      Boolean(attachment.contentType?.startsWith("image/")),
    ),
  );
  if (!carrier) return;
  recordImageRules(mongo, carrier, rules, imageBytes, parentMessageIds).catch(
    (error: unknown) =>
      console.warn(
        `⚠️ [DiscordService] Could not keep image rules for ${carrier.id}: ${(error as Error)?.message ?? error}`,
      ),
  );
}

function recordSessionReplyPosts(
  channelId: string,
  sentMessages: Message[],
): void {
  if (!sentMessages.length) return;
  ChannelSessionCache.recordBotPosts(
    channelId,
    sentMessages.map((sentMessage) => sentMessage.id),
  );

  const annotationTurns: ChatMessage[] = [];
  for (const sentMessage of sentMessages) {
    const attachments: AttachmentPart[] = [];
    for (const attachment of sentMessage.attachments?.values() ?? []) {
      const kind = attachment.contentType?.startsWith("image/")
        ? "image"
        : attachment.contentType?.startsWith("video/")
          ? "video"
          : attachment.contentType?.startsWith("audio/")
            ? "audio"
            : "file";
      const mediaUrl = attachment.proxyURL || attachment.url;
      attachments.push({
        kind,
        description: attachment.description || attachment.name || undefined,
        ...(attachment.size
          ? { sizeMb: (attachment.size / 1024 / 1024).toFixed(2) }
          : {}),
        ...(mediaUrl?.startsWith("http") ? { url: mediaUrl } : {}),
      });
    }
    if (!attachments.length) continue;
    const annotation = buildMessageAnnotation({
      forId: sentMessage.id,
      attachments,
    });
    if (annotation) {
      annotationTurns.push({ role: "system", content: annotation });
    }
  }
  if (annotationTurns.length) {
    ChannelSessionCache.appendFrozenTurns(channelId, annotationTurns);
  }
}

async function replyMessage(
  queuedDatum: {
    message: import("discord.js").Message;
    recentMessages: import("discord.js").Collection<
      string,
      import("discord.js").Message
    >;
    actionType?: string;
    replyMode?: ReplyMode;
    timings?: PrepTimings;
  },
  localMongo: import("mongodb").MongoClient,
  steering: SteerableTurn | null = null,
) {
  // Handles incoming Discord messages and message updates
  const message = queuedDatum.message;
  // Messages someone showed him ("Show Lupos") read as they were shown.
  // Applied as the turn starts, so a message shown while it queued counts.
  applyLends(queuedDatum.recentMessages);
  const timings =
    queuedDatum.timings ?? new PrepTimings(message.createdTimestamp);
  timings.recordQueueWait();
  const actionType = queuedDatum.actionType;
  const replyMode = queuedDatum.replyMode ?? "mention";

  const client = message.client;
  const guild = (message as Message).guild;
  const channel = (message as Message).channel;
  const member = (message as Message).member;
  const user = message.author;
  const combinedNames = utilities.getCombinedNamesFromUserOrMember({
    member,
    user,
  });

  CurrentService.setUser(user);
  CurrentService.setMessage(message);
  CurrentService.setStartTime(Date.now());
  CurrentService.clearTraceId();

  // Check if message was deleted before we start processing
  if (DiscordState.isMessageCancelled((message as Message).id)) {
    console.log(
      `🗑️ [DiscordService] Message ${(message as Message).id} was deleted before processing started, skipping.`,
    );
    DiscordState.cancelledMessageIds.delete((message as Message).id);
    return;
  }

  // An uninvited interjection that sat in the reply queue behind other
  // turns has missed its moment — drop it rather than answer stale chat.
  if (
    replyMode === "ambient" &&
    Date.now() - (message as Message).createdTimestamp >
      AMBIENT_LIMITS.maxQueueDelayMs
  ) {
    console.log(
      `🌙 [DiscordService] Dropped ambient turn for ${(message as Message).id} — waited too long in the queue.`,
    );
    return;
  }

  let combinedGuildInformation: string | null = null;
  let combinedChannelInformation: string | null = null;

  // Live presence statuses for the whole reply lifecycle — "👀 Reading…",
  // "🤔 Thinking…", tool-by-tool progress, then a recap that yields
  // to his current mood after a few seconds.
  const statusTracker = new AgentStatusTracker({
    pushStatus: (status) =>
      DiscordUtilityService.setUserActivity(client, status),
    username: user?.username || "someone",
    fetchIdleStatus: async () => {
      const snapshot =
        (await PrismService.getSomaticSnapshot()) as unknown as PrismSomaticSnapshot;
      if (!snapshot?.emotion) return null;
      return formatMoodStatusLine(formatEmotionDetail(snapshot.emotion));
    },
  });

  const start = performance.now();

  if (guild) {
    combinedGuildInformation =
      utilities.getCombinedGuildInformationFromGuild(guild) || null;
    combinedChannelInformation =
      utilities.getCombinedChannelInformationFromChannel(
        channel as import("discord.js").TextChannel,
      ) || null;
    console.log(
      ...LogFormatter.receivedGuildMessage(
        message as Message,
        actionType || "",
      ),
    );
  } else {
    console.log(
      ...LogFormatter.receivedDirectMessage(
        message as Message,
        actionType || "",
      ),
    );
  }

  // Emoji reactions are no longer pre-generated here — the agent reacts
  // autonomously via the react_to_discord_message tool (message ids ride
  // in the <discord-message> envelopes).

  // Image detection is no longer needed — the agent decides autonomously
  // whether to generate images via the generate_image tool.

  // Extract content from recent messages — either the full heuristic
  // window (rebaseline) or only the slice newer than the piggyback
  // session's watermark, so the frozen history keeps its exact bytes
  // and the provider's prompt cache stays warm across rapid triggers.
  const sessionChannelId = (message as Message).channel.id;
  const heuristicWindowSize =
    await AIService.generateTextDetermineHowManyMessagesToFetch(
      (message as Message).content,
      message,
      "",
    );
  const sessionPlan = ChannelSessionCache.planFor({
    channelId: sessionChannelId,
    recentMessageIds: [...queuedDatum.recentMessages.keys()],
    windowSize: heuristicWindowSize,
  });
  const piggybackPlan = sessionPlan.mode === "piggyback" ? sessionPlan : null;
  if (!piggybackPlan) {
    console.log(
      `🧩 [DiscordService] Session rebaseline for channel ${sessionChannelId}: ${sessionPlan.mode === "rebaseline" ? sessionPlan.reason : ""}`,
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
        message: message as Message,
        recentMessages: queuedDatum.recentMessages,
        extractedMessageIds: new Set(
          windowMessages.map((windowMessage) => windowMessage.id),
        ),
        localMongo,
      }),
    timings,
  };

  const {
    conversation: extractedConversation,
    memberMentionsCollection,
    messagesEmojisCollection,
    messagesImagesCollection,
    participantsAvatarsCollection,
    participantsCollection,
    participantsMembersCollection,
    participantsUsersCollection,
    representedMessageIds,
    userMentionsCollection,
  } = await timings.time("extract", () =>
    extractContentFromMessages(queuedDatum, localMongo, extractOptions),
  );

  const conversation = piggybackPlan
    ? [...piggybackPlan.session.frozenConversation, ...extractedConversation]
    : extractedConversation;

  // Check if message was deleted during content extraction
  if (DiscordState.isMessageCancelled((message as Message).id)) {
    console.log(
      `🗑️ [DiscordService] Message ${(message as Message).id} was deleted during content extraction, aborting.`,
    );
    DiscordState.cancelledMessageIds.delete((message as Message).id);
    statusTracker.finishCancelled();
    stopTypingIfChannelIdle(sessionChannelId);
    CurrentService.clearTraceId();
    return;
  }

  const {
    generatedText,
    image,
    audioRef,
    videoUrl,
    imageUrl,
    imagePrompt,
    imageRules,
    imageRuleParentIds,
    passed,
    reactionOnly,
  } = await buildAndGenerateReply({
    conversation: conversation as unknown as Record<string, unknown>[],
    memberMentionsCollection,
    messagesEmojisCollection,
    messagesImagesCollection,
    participantsAvatarsCollection:
      participantsAvatarsCollection as import("discord.js").Collection<
        string,
        string
      >,
    participantsCollection:
      participantsCollection as unknown as import("discord.js").Collection<
        string,
        GuildMember | User | { id: string }
      >,
    participantsMembersCollection,
    participantsUsersCollection,
    queuedDatum,
    userMentionsCollection,
    localMongo,
    statusTracker,
    session: {
      channelId: sessionChannelId,
      piggyback: !!piggybackPlan,
      representedMessageIds,
      cumulativeParticipantUserIds:
        piggybackPlan?.session.participantUserIds ?? [],
    },
    replyMode,
    ...(steering && { steering }),
    timings,
  });

  const generatedTextResponse = generatedText;
  const generatedImage = image;
  const generatedAudioRef = audioRef;
  const generatedVideoUrl = videoUrl;
  const generatedImageUrl = imageUrl;

  // (Image conversations are already saved per-call inside generateImage)

  // Deleted while the reply was generated (an abandoned agent turn comes
  // back empty) — checked before the empty-reply fallback, which would
  // otherwise post "..." into the channel for a message that is gone.
  if (DiscordState.isMessageCancelled((message as Message).id)) {
    console.log(
      `🗑️ [DiscordService] Message ${(message as Message).id} was deleted during reply generation, not sending reply.`,
    );
    DiscordState.cancelledMessageIds.delete((message as Message).id);
    ChannelSessionCache.invalidate(sessionChannelId);
    statusTracker.finishCancelled();
    return;
  }

  const nothingToPost =
    !generatedTextResponse &&
    !generatedImage &&
    !generatedAudioRef &&
    !generatedVideoUrl &&
    !generatedImageUrl;

  // Unaddressed and he chose silence ([[pass]]): post nothing, leave the
  // channel session as it was (PromptBuilder skipped the commit), and
  // stop typing unless another reply for this channel is queued. An
  // ambient turn that failed or came back empty is silent too — the
  // "..." fallback below is for people who actually asked him something.
  // Addressed, and his reaction was the whole answer: no words, but the
  // reaction must be there for the person who asked (ReactionOnlyReply).
  if (reactionOnly) {
    let delivered = false;
    try {
      const outcome = await confirmReactionOnly(message as Message);
      if (outcome !== "reacted") {
        console.warn(
          `🫡 [DiscordService] Reaction-only answer to ${(message as Message).id} had no reaction on it: ${outcome}.`,
        );
      }
      // Delivered only when the member can see it: his reaction is
      // there, or the fallback went out. A deleted message or a check
      // that could not be made answers no one, so folded follow-ups are
      // handed back to be answered on their own.
      delivered = outcome === "reacted" || outcome.startsWith("fallback");
    } catch (error: unknown) {
      console.warn(
        `❌ [DiscordService] Reaction-only answer to ${(message as Message).id} could not be shown: ${String(error)}`,
      );
      statusTracker.finishError();
    }
    if (delivered) {
      if (steering) steering.delivered = true;
      statusTracker.finishSuccess();
      await recordReplyMetrics(localMongo, message as Message).catch(
        (error: unknown) =>
          console.warn(
            `📉 [DiscordService] Reply metrics for ${(message as Message).id} not recorded: ${String(error)}`,
          ),
      );
    } else {
      statusTracker.finishCancelled();
    }
    CurrentService.clearModels();
    CurrentService.clearModelTypes();
    stopTypingIfChannelIdle(sessionChannelId);
    CurrentService.clearTraceId();
    return;
  }

  if (passed || (replyMode === "ambient" && nothingToPost)) {
    if (!passed) ChannelSessionCache.invalidate(sessionChannelId);
    statusTracker.finishCancelled();
    stopTypingIfChannelIdle(sessionChannelId);
    CurrentService.clearTraceId();
    return;
  }

  if (nothingToPost) {
    // The committed session expects this turn's reply to exist in the
    // channel — without one, the frozen history would drift from Discord.
    ChannelSessionCache.invalidate(sessionChannelId);
    statusTracker.finishError();
    await message.reply({ content: "...", ...NO_PING });
    DiscordState.lastMessageSentTime = TemporalHelpers.nowISO();

    console.error(`❌ [DiscordService:replyMessage] NO RESPONSE GENERATED
${member ? `Member: ${combinedNames}` : `User: ${combinedNames}`}
${combinedGuildInformation ? `Guild: ${combinedGuildInformation}` : "Direct Message"}
${combinedChannelInformation ? `Channel: ${combinedChannelInformation}` : ""}
${combinedGuildInformation && combinedChannelInformation ? `URL: ${utilities.getDiscordMessageUrl(guild?.id || "", channel?.id || "", (message as Message).id)}` : ""}`);
    return;
  }
  // SEND THE REPLY
  try {
    await message.fetch();

    const { sentMessages } = await DiscordUtilityService.sendMessageInChunks(
      "reply",
      message,
      generatedTextResponse,
      generatedImage as Buffer | null,
      // The generate_image prompt (when one exists) becomes the attachment's
      // filename/description, so future context rebuilds can describe the
      // image instead of falling back to the meaningless "lupos.png".
      imagePrompt ?? null,
      generatedAudioRef,
      generatedVideoUrl,
      generatedImageUrl,
      { ambient: replyMode === "ambient" },
    );
    recordSessionReplyPosts(sessionChannelId, sentMessages);
    keepPostedImageRules(
      localMongo,
      sentMessages,
      imageRules ?? null,
      generatedImage as Buffer | null,
      imageRuleParentIds ?? [],
    );
    if (steering) steering.delivered = true;
    // Reply landed — replace the live status with the persistent recap.
    statusTracker.finishSuccess();
  } catch (error: unknown) {
    ChannelSessionCache.invalidate(sessionChannelId);
    statusTracker.finishError();
    console.warn(`❌ [DiscordService:replyMessage] MESSAGE NOT FOUND (OR DELETED)
            ${error}
    ${member ? `Member: ${combinedNames}` : `User: ${combinedNames}`}
    ${combinedGuildInformation ? `Guild: ${combinedGuildInformation}` : "Direct Message"}
    ${combinedChannelInformation ? `Channel: ${combinedChannelInformation}` : ""}
    ${combinedGuildInformation && combinedChannelInformation ? `URL: ${utilities.getDiscordMessageUrl(guild?.id || "", channel?.id || "", (message as Message).id)}` : ""}`);

    return;
  }

  DiscordState.lastMessageSentTime = TemporalHelpers.nowISO();
  CurrentService.setEndTime(Date.now());

  // Fire-and-forget memory extraction from the conversation — only where
  // @everyone can read along, so nothing said in a private channel
  // resurfaces as a "memory" somewhere public.
  const guildId = (message as Message).guildId;
  if (
    guildId &&
    conversation?.length > 0 &&
    isVisibleToEveryone((message as Message).channel)
  ) {
    const memoryParticipants = buildMemoryParticipants(
      participantsCollection,
      memberMentionsCollection,
    );
    if (memoryParticipants.length > 0) {
      // Only send the last ~10 user messages for extraction (skip system/assistant)
      const recentUserMessages = conversation
        .filter((m: ChatMessage) => m.role === "user")
        .slice(-10);

      PrismService.extractMemories({
        guildId,
        channelId: (message as Message).channel?.id || "",
        messages: recentUserMessages,
        participants: memoryParticipants,
        sourceMessageId: (message as Message).id,
        traceId: CurrentService.getTraceId() || undefined,
      })
        .then((result: TransformedPrismResponse) => {
          if (result?.count && result.count > 0) {
            console.log(
              `🧠 [DiscordService] Extracted ${result.count} memory/memories from conversation.`,
            );
          }
        })
        .catch((error: Error) => {
          console.warn(
            `🧠 [DiscordService] Memory extraction failed: ${error.message}`,
          );
        });
    }
  }

  const end = performance.now();
  const duration = end - start;

  if (guild) {
    console.log(
      ...LogFormatter.replyGuildMessageSuccess(
        message,
        generatedTextResponse || "",
        duration,
      ),
    );
  } else {
    console.log(
      ...LogFormatter.replyDirectMessageSuccess(
        message,
        generatedTextResponse || "",
        duration,
      ),
    );
  }

  await recordReplyMetrics(localMongo, message as Message);
  CurrentService.clearTraceId();

  return;
}

/**
 * Queue, as their own turns, the follow-ups a finished turn took in
 * (TurnSteering) but did not answer — it failed, was abandoned, its reply
 * never posted, or the follow-up only reached it as it ended. They pass
 * the turn allowance then, like any turn (a fold itself is free).
 */
async function requeueUnansweredFolds(
  client: Client,
  localMongo: import("mongodb").MongoClient,
  steering: SteerableTurn,
) {
  for (const fold of await steering.settle()) {
    if (DiscordState.isMessageCancelled(fold.message.id)) continue;
    console.log(
      `🧵 [DiscordService] Follow-up ${fold.message.id} was not answered by the turn it joined — queueing it as its own turn.`,
    );
    try {
      if (!(await admitAgentTurn(fold.message))) continue;
      await acceptAndQueueReply(
        client,
        localMongo,
        fold.message,
        "CREATE",
        fold.replyMode,
      );
    } catch (error: unknown) {
      console.error(
        `❌ [DiscordService] Could not queue follow-up ${fold.message.id}:`,
        error,
      );
    }
  }
}

async function luposOnReady(
  client: Client,
  { mongo }: { mongo: import("mongodb").MongoClient },
) {
  console.log(...LogFormatter.botReady(client));
  consoleLogAllGuilds(client);

  try {
    const db = mongo.db(MONGO_DB_NAME);
    const messagesCollection = db.collection("Messages");
    await messagesCollection.createIndex(
      { guildId: 1, createdTimestamp: -1 },
      { background: true },
    );
    await messagesCollection.createIndex(
      { guildId: 1, channelId: 1, createdTimestamp: -1 },
      { background: true },
    );
    await messagesCollection.createIndex(
      { guildId: 1, "mentions.users.id": 1, createdTimestamp: -1 },
      { background: true },
    );
    await messagesCollection.createIndex(
      { guildId: 1, "author.id": 1, createdTimestamp: -1 },
      { background: true },
    );
    await messagesCollection.createIndex(
      { isDeleted: 1 },
      { background: true, partialFilterExpression: { isDeleted: true } },
    );
    console.log("🔌 [DiscordService] Messages compound indexes ensured");

    const guessWhoScoresCollection = db.collection("GuessWhoGameScore");
    await guessWhoScoresCollection.createIndex(
      { userId: 1, guildId: 1 },
      { unique: true, background: true },
    );
    await guessWhoScoresCollection.createIndex(
      { guildId: 1, score: -1 },
      { background: true },
    );
    console.log(
      "🔌 [DiscordService] GuessWhoGameScore compound indexes ensured",
    );

    const beatUpVotesCollection = db.collection("BeatUpGameVotes");
    await beatUpVotesCollection.createIndex(
      { targetId: 1, guildId: 1 },
      { unique: true, background: true },
    );
    console.log("🔌 [DiscordService] BeatUpGameVotes unique index ensured");

    const beatUpCooldownsCollection = db.collection("BeatUpGameCooldowns");
    await beatUpCooldownsCollection.createIndex(
      { userId: 1, guildId: 1, type: 1 },
      { unique: true, background: true },
    );
    console.log("🔌 [DiscordService] BeatUpGameCooldowns unique index ensured");

    const shockStatisticsCollection = db.collection("ShockGameStatistics");
    await shockStatisticsCollection.createIndex(
      { userId: 1, guildId: 1 },
      { unique: true, background: true },
    );
    console.log("🔌 [DiscordService] ShockGameStatistics unique index ensured");

    // Its own catch: a failure here used to throw out of this block and
    // leave every index after it (ActiveStreamers) unbuilt.
    await ensureGameActivityIndexes(db.collection("GameActivity"))
      .then(({ mergedDocuments }) =>
        console.log(
          `🔌 [DiscordService] GameActivity indexes ensured${mergedDocuments ? ` (merged ${mergedDocuments} duplicate game document(s))` : ""}`,
        ),
      )
      .catch((gameActivityIndexError: unknown) =>
        console.error(
          "⚠️ [DiscordService] GameActivity indexes failed:",
          gameActivityIndexError,
        ),
      );

    const activeStreamersCollection = db.collection("ActiveStreamers");
    await activeStreamersCollection.createIndex(
      { userId: 1 },
      { unique: true, background: true },
    );
    console.log("🔌 [DiscordService] ActiveStreamers index ensured");
  } catch (indexError: unknown) {
    console.error(
      "⚠️ [DiscordService] Failed to create database indexes:",
      indexError,
    );
  }

  // Warm up the Discord REST connection pool — the first REST call after
  // gateway connect can stall on DNS/TLS in Docker (Synology bridge network).
  // Issuing a lightweight call here primes the pool so sendTyping() doesn't hang.
  try {
    if (client.application) {
      await client.application.fetch();
      console.log("🔌 [DiscordService] REST connection pool warmed up");
    }
  } catch (error: unknown) {
    console.warn(
      `⚠️ [DiscordService] REST warmup failed: ${(error as Error).message}`,
    );
  }

  // ─── Maintenance Gate ──────────────────────────────────────────
  if (config.UNDER_MAINTENANCE) {
    if (client.user) {
      client.user.setPresence({
        activities: [{ name: "🚧 Under maintenance 🚧", type: 4 }],
        status: "idle",
      });
    }
    console.log(
      "🚧 Lupos is under maintenance — skipping normal initialization.",
    );
    return;
  }

  DiscordUtilityService.setUserActivity(
    client,
    APRIL_FOOLS_MODE ? `:3` : `Don't @ me...`,
  );

  if (mode === "services" || !mode) {
    // Reconcile deathroll games interrupted by the previous shutdown/restart
    try {
      await reconcileInterruptedGames(client);
    } catch (error: unknown) {
      console.error(
        "⚠️ [DiscordService] Failed to reconcile interrupted deathroll games:",
        error,
      );
    }

    // Same sweep for interrupted royales (marks the message, refunds wagers)
    try {
      await reconcileInterruptedRoyales(client);
    } catch (error: unknown) {
      console.error(
        "⚠️ [DiscordService] Failed to reconcile interrupted royales:",
        error,
      );
    }

    // And for interrupted heists (voids the job, refunds all stakes)
    try {
      await reconcileInterruptedHeists(client);
    } catch (error: unknown) {
      console.error(
        "⚠️ [DiscordService] Failed to reconcile interrupted heists:",
        error,
      );
    }

    await generateRolesEmbedMessage(client);

    // ─── Boot sweeps (config-gated, default OFF) ──────────────────
    // These used to run unconditionally on every `services` boot. They are
    // destructive (mass kick / bulk role strip), so they now fail safe and
    // must be explicitly opted into via env flags set to the literal "true".
    if (config.ENABLE_BOOT_ACCOUNT_SWEEP) {
      // Sweep existing members: kick accounts < 4 weeks old that joined while bot was offline
      await luposOnReadyDeleteNewAccounts(client);
    } else {
      console.log(
        "⏭️ [luposOnReady] Boot account sweep skipped — set ENABLE_BOOT_ACCOUNT_SWEEP=true to enable.",
      );
    }

    if (config.ENABLE_BOOT_ROLE_REVOKE) {
      // Bulk role revocation — strip target role from all members in the specified guild
      await revokeRoleFromAllMembers(client);
    } else {
      console.log(
        "⏭️ [luposOnReady] Boot role revoke skipped — set ENABLE_BOOT_ROLE_REVOKE=true to enable.",
      );
    }

    if (config.ROLE_ID_BIRTHDAY_MONTH) {
      BirthdayJob.startJob(client, mongo);
    }

    // Agent reminders (schedule_discord_reminder) — delivered from Mongo
    // every 30s; one process only, like the other scheduled jobs.
    const { default: RemindersJob } =
      await import("#root/jobs/scheduled/RemindersJob.ts");
    RemindersJob.startJob(client);

    if (config.EMOJI_ID_FLAG && config.ROLE_ID_FLAG) {
      EventReactJob.startJob(client, mongo);
    }

    PermanentTimeOutJob.startJob(client);

    // The laugh-only rule while message content is withheld: an AutoMod
    // rule finds the laughs, the execution handler deletes them.
    LaughOnlyAutoMod.start(client);

    // Silent voice-presence gold (1g/min with ≥2 humans, capped daily)
    ActivityGold.startVoiceGoldSweep(client);

    if (
      config.CHANNEL_ID_POLITICS &&
      config.ROLE_ID_YAPPER &&
      config.ROLE_ID_REACTOR
    ) {
      ActivityRoleAssignmentJob.startJob({
        client,
        mongo,
        primaryChannelId: config.CHANNEL_ID_POLITICS as string,
        roleIdYapper: config.ROLE_ID_YAPPER,
        roleIdReactor: config.ROLE_ID_REACTOR,
        periodMinutes: 60,
        intervalMinutes: 1,
      });
    }
  } else if (mode === "messages") {
    // Reset bot nickname to "Lupos" in specific guild on startup
    try {
      const targetGuild = client.guilds.cache.get(
        config.GUILD_ID_GROBBULUS as string,
      );
      if (targetGuild) {
        const botMember = await targetGuild.members.fetch(client.user!.id);
        if (botMember) {
          await botMember.setNickname("Lupos");
          console.log(
            `Bot nickname reset to "Lupos" in guild ${targetGuild.name}`,
          );
        }
      }
    } catch (error: unknown) {
      console.error("Failed to reset bot nickname on startup:", error);
    }

    // April Fools: Random tag job
    if (APRIL_FOOLS_MODE) {
      RandomTagJob.startJob({
        client,
        guildId: config.GUILD_ID_PRIMARY as string,
        channelId: config.CHANNEL_ID_POLITICS as string,
      });

      // April Fools: Server icon rotation
      ServerIconJob.startJob({
        client,
        guildId: config.GUILD_ID_PRIMARY as string,
      });
    }
  }

  // Countdown icon overlays — run in ALL modes (daily countdown on guild icon)
  const countdownIconDefinitions = [
    {
      guildId: config.GUILD_ID_PRIMARY,
      targetDateString: config.COUNTDOWN_ICON_TARGET_DATE,
      baseIconFilename: "base-icon.gif",
      baseIconFallbackUrl:
        "https://cdn.discordapp.com/attachments/634583290984136716/1524160419399467168/whitemane-icon-fire-ashes-final.gif",
    },
    {
      guildId: config.GUILD_ID_CLOCK_CREW,
      targetDateString: config.COUNTDOWN_ICON_TARGET_DATE_CLOCK_CREW,
      baseIconFilename: "clock-crew-base-icon.png",
    },
  ];
  const activeCountdownDefinitions = countdownIconDefinitions.filter(
    (definition) => definition.guildId && definition.targetDateString,
  );
  if (activeCountdownDefinitions.length > 0) {
    const { parseTargetDateString } =
      await import("#root/utilities/CountdownIconOverlay.ts");
    for (const definition of activeCountdownDefinitions) {
      CountdownIconJob.startJob({
        client,
        guildId: definition.guildId as string,
        targetDate: parseTargetDateString(
          definition.targetDateString as string,
        ),
        baseIconFilename: definition.baseIconFilename,
        baseIconFallbackUrl: definition.baseIconFallbackUrl,
      });
    }
  }
}

async function luposOnReadyReports(
  client: Client,
  mongo: import("mongodb").MongoClient,
) {
  utilities.consoleLog("<", "luposOnReadyReports");
  utilities.consoleLog(
    "=",
    `Logged in as ${DiscordUtilityService.getBotName(client)}`,
  );
  try {
    await mongo.connect();
    utilities.consoleLog("=", "Connected to MongoDB");
  } catch (error: unknown) {
    utilities.consoleLog("=", `Error connecting to MongoDB \n${error}`);
  }
  DiscordUtilityService.displayAllChannelActivity(client);
  utilities.consoleLog(">", "luposOnReadyReports");
}

async function luposOnReadyCloneMessages(
  client: Client,
  { localMongo }: { localMongo: import("mongodb").MongoClient },
) {
  await DiscordUtilityService.fetchAndSaveAllServerMessages(
    client,
    localMongo,
    DISCORD_GUILDS.whitemane,
  );

  // Backfill media archive for Lupos messages with Discord CDN URLs
  await DiscordUtilityService.backfillMediaArchive(client, localMongo, {
    authorIds: ["1198099566088699904"],
    guildId: DISCORD_GUILDS.whitemane,
  });
}

async function luposOnReadyRescrapeChannels(
  client: Client,
  {
    localMongo,
    channelIds,
    guildIds,
    dateLimit,
  }: {
    localMongo: import("mongodb").MongoClient;
    channelIds?: string[];
    guildIds?: string[];
    dateLimit?: string;
  },
) {
  const guilds = guildIds || [...client.guilds.cache.keys()];
  const limit = dateLimit || "2025-01-01";

  for (const guildId of guilds) {
    const guild = client.guilds.cache.get(guildId);
    const guildName = guild?.name || guildId;
    console.log(
      `[rescrape:channels] Rescraping guild "${guildName}" (${guildId})${channelIds ? ` — ${channelIds.length} channel(s)` : " — all channels"} | dateLimit: ${limit}`,
    );

    await DiscordUtilityService.fetchAndSaveAllServerMessages(
      client,
      localMongo,
      guildId,
      {
        channelIds: channelIds || undefined,
        dateLimit: limit,
        autoResume: false,
        forceUpdate: true,
      },
    );
    console.log(`[rescrape:channels] Done with guild "${guildName}".`);
  }

  console.log(`[rescrape:channels] All guilds complete.`);
  process.exit(0);
}

async function luposOnReadyDeleteDuplicateMessages(
  client: Client,
  { localMongo }: { localMongo: import("mongodb").MongoClient },
) {
  await DiscordUtilityService.deleteDuplicateMessagesByID(localMongo);
}

/**
 * Check if a message or its replied-to message contains flagged words.
 * If flagged, sends a reply and returns true; otherwise returns false.

 */
async function rejectIfFlaggedContent(message: Message) {
  const FLAGGED_REPLY = "beep boop, no slurs, ya dumbass";

  // Check direct message content
  if (
    (message as Message).content &&
    CensorService.containsFlaggedWords((message as Message).content)
  ) {
    console.log(
      `⛔ [DiscordService] Message contains flagged words, ignoring.`,
    );
    try {
      await message.reply({ content: FLAGGED_REPLY, ...NO_PING });
    } catch (error: unknown) {
      console.log("Error sending flagged words response:", error);
    }
    return true;
  }

  // Check replied-to message content
  if (message.reference && (message.reference.messageId as string)) {
    try {
      const repliedMessage = withLentContent(
        await (message as Message).channel.messages.fetch(
          message.reference.messageId as string,
        ),
      );
      if (
        repliedMessage.content &&
        CensorService.containsFlaggedWords(repliedMessage.content)
      ) {
        console.log(
          `⛔ [DiscordService] Replied message contains flagged words, ignoring.`,
        );
        try {
          await message.reply({ content: FLAGGED_REPLY, ...NO_PING });
        } catch (error: unknown) {
          console.log("Error sending flagged words response:", error);
        }
        return true;
      }
    } catch (error: unknown) {
      console.log("Error fetching replied message:", error);
    }
  }

  return false;
}

/**
 * Send a self-destructing maintenance mode countdown message.
 * Randomly selects an explosion GIF and counts down from 10s before deleting.

 */
async function sendMaintenanceCountdown(message: Message) {
  let secondsRemaining = 10;
  const randomExplosionGif =
    EXPLOSION_GIFS[Math.floor(Math.random() * EXPLOSION_GIFS.length)];

  try {
    const sentMessage = await message.reply({
      content: `I AM CURRENTLY UNDER MAINTENANCE, TRY AGAIN LATER.\nMESSAGE SELF DESTRUCTING IN ${secondsRemaining} SECONDS`,
      ...NO_PING,
    });

    const interval = setInterval(async () => {
      secondsRemaining--;
      try {
        if (secondsRemaining <= 0) {
          clearInterval(interval);
          await sentMessage.delete();
        } else if (secondsRemaining < 3) {
          await sentMessage.edit(randomExplosionGif);
        } else {
          await sentMessage.edit(
            `I AM CURRENTLY UNDER MAINTENANCE, TRY AGAIN LATER.\nMESSAGE SELF DESTRUCTING IN ${secondsRemaining} SECONDS`,
          );
        }
      } catch (error: unknown) {
        console.error(error);
        clearInterval(interval);
      }
    }, 1000);
  } catch (error: unknown) {
    console.error(error);
  }
}

/** Stop the channel's typing indicator (no-op when none is running). */
function stopTyping(channelId: string) {
  if (DiscordState.typingIntervals[channelId]) {
    DiscordUtilityService.clearTypingInterval(
      DiscordState.typingIntervals[channelId],
    );
    delete DiscordState.typingIntervals[channelId];
  }
}

/** Stop the channel's typing indicator unless another reply for it is queued. */
function stopTypingIfChannelIdle(channelId: string) {
  if (
    !DiscordState.queuedData.some(
      (q: QueuedMessageData) => q.message?.channel?.id === channelId,
    )
  ) {
    stopTyping(channelId);
  }
}

/** Whether the author is on an ignore list or holds an ignored role. */
function isIgnoredAuthor(message: Message) {
  if (BotSettingsService.get("USER_IDS_IGNORE").includes(message.author.id)) {
    return true;
  }
  const member = (message as Message).member;
  return Boolean(
    member?.roles.cache.some((role: import("discord.js").Role) =>
      BotSettingsService.get("ROLES_IDS_IGNORE").includes(role.id),
    ),
  );
}

/**
 * Take a turn from the author's agent-turn allowance. Over the limit the
 * message gets one ⏳ reaction instead of a reply.
 */
async function admitAgentTurn(message: Message) {
  const verdict = agentTurnRateLimiter.consume(message.author.id);
  if (!verdict) return true;
  console.log(
    `⏳ [processMessage] ${message.author.username} hit the ${verdict} agent-turn limit — reacting instead of replying.`,
  );
  try {
    await message.react(RATE_LIMITED_REACTION);
  } catch (error: unknown) {
    console.warn(
      `⚠️ [processMessage] Could not add the rate-limit reaction: ${(error as Error).message}`,
    );
  }
  return false;
}

async function processMessage(
  client: Client,
  {
    localMongo,
  }: {
    mongo: import("mongodb").MongoClient;
    localMongo: import("mongodb").MongoClient;
  },
  message: Message,
  actionType: string,
) {
  const isDirectMessage = (message as Message).channel.type === ChannelType.DM;
  const isSelfMessage = message.author.id === client.user!.id;
  const isDirectMessageFromSelf = isDirectMessage && isSelfMessage;
  const isMessageFromBot = message.author.bot;
  const isMentioningBot = isDirectMessage || message.mentions.has(client.user!);

  if ((message as Message).guildId === (config.GUILD_ID_GROBBULUS as string)) {
    return;
  }

  // A listed member's NEW laugh-only messages ("lol", "lmao", "haha", …),
  // and laughs with one word ("what lmao"), are deleted as they arrive and
  // never reach the rest of the pipeline.
  // This reads the content; while Discord withholds it, LaughOnlyAutoMod
  // deletes them instead.
  if (
    actionType === "CREATE" &&
    !isDirectMessage &&
    !isMessageFromBot &&
    BotSettingsService.get("USER_IDS_LAUGH_ONLY_DELETED").includes(
      message.author.id,
    ) &&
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
    pointsIntoRunningTurn(message as Message);
  const addressing: AddressingMode | null =
    (resolvedAddressing === "reply" || pointing) &&
    isMessageContentWithheld(message)
      ? null
      : pointing
        ? "reply"
        : resolvedAddressing;

  // Check for flagged words in message content or replied-to content —
  // on every path that can lead to a reply.
  if (!isSelfMessage && !isMessageFromBot && addressing) {
    if (await rejectIfFlaggedContent(message)) return;
  }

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
Guild: ${(message as Message).guild?.name}
Channel: #${((message as Message).channel as TextChannel)?.name}
Author: ${utilities.getCombinedNamesFromUserOrMember({ member: (message as Message).member, user: message.author })}
URL: ${utilities.getDiscordMessageUrl((message as Message).guild?.id || "", (message as Message).channel.id, (message as Message).id)}`;

      console.log(logMessage);
    }
  } catch (error: unknown) {
    console.log("Error saving message to MongoDB:", error);
  }

  if (config.CHANNEL_IDS_JUKEBOX.includes((message as Message).channelId)) {
    await YouTubeService.searchAndPlay(client, message);
    await YouTubeService.stop(client, message);
    await YouTubeService.next(client, message);
    await YouTubeService.pause(client, message);
    await YouTubeService.resume(client, message);
    await YouTubeService.setVolume(client, message);
  }

  if (!addressing) {
    // Not talking to Lupos — in an ambient channel he may still chime in.
    await considerAmbientInterjection(client, localMongo, message, actionType);
    return;
  }

  // IGNORE MESSAGES FROM BOT ACCOUNTS
  if (isMessageFromBot) {
    return;
  }

  // ASSIGN ROLES TO USERS BASED ON CHANNELS
  for (const channel of channels) {
    if ((message as Message).channelId === channel.id) {
      await DiscordUtilityService.addRoleToMember(
        (message as Message).member!,
        channel.roleId,
      );
    }
  }

  // IGNORE MESSAGES FROM THE BOT ITSELF
  if (isDirectMessageFromSelf) {
    return;
  }

  // IGNORE MESSAGES FROM SPECIFIC USERS AND USERS WITH SPECIFIC ROLES
  if (isIgnoredAuthor(message)) {
    return;
  }

  if (config.UNDER_MAINTENANCE && message.author.id !== DISCORD_USERS.owner) {
    // Only the owner can interact with Lupos during maintenance
    if ((message as Message).guild?.id === config.GUILD_ID_PRIMARY) {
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
  localMongo: import("mongodb").MongoClient,
  message: Message,
  actionType: string,
) {
  if (actionType !== "CREATE") return;
  if (
    !BotSettingsService.get("CHANNEL_IDS_AMBIENT").includes(
      (message as Message).channelId,
    )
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
  if (DiscordState.isMessageCancelled((message as Message).id)) return;
  if (agentTurnRateLimiter.consume(message.author.id)) return;
  recordAmbientInterjection((message as Message).channelId);
  console.log(
    `🌙 [processMessage] Chiming in unaddressed on ${(message as Message).id} in #${((message as Message).channel as TextChannel)?.name} (score ${verdict.score}).`,
  );
  await acceptAndQueueReply(client, localMongo, message, actionType, "ambient");
}

/**
 * One answered message in MetricsMessageGeneration, the activity endpoint's
 * count of Discord replies: a posted reply and a reaction-only answer alike.
 */
async function recordReplyMetrics(
  localMongo: import("mongodb").MongoClient,
  message: Message,
): Promise<void> {
  const models = CurrentService.getModels();
  const modelTypes = CurrentService.getModelTypes();

  const db = localMongo.db(MONGO_DB_NAME);
  const collection2 = db.collection("MetricsMessageGeneration");
  await collection2.insertOne({
    models: models.join(", "),
    modelTypes: modelTypes.join(", "),
    guildId: message.guild?.id || "DM",
    guildName: message.guild?.name || "DM",
    channel: (message.channel as TextChannel)?.name || "DM",
    channelId: message.channel?.id || "DM",
    messageId: message.id,
    userId: message.author?.id,
    userName: message.author?.username,
    content: message.cleanContent,
  });
  CurrentService.clearModels();
  CurrentService.clearModelTypes();
}

/**
 * The tail every reply path shares once a message has passed its gates:
 * record it as taken, start typing, fetch its history and queue it on the
 * single global reply queue (draining the queue if nothing else is).
 */
async function acceptAndQueueReply(
  client: Client,
  localMongo: import("mongodb").MongoClient,
  message: Message,
  actionType: string,
  replyMode: ReplyMode,
) {
  // Every gate passed — this message gets a reply. Recording it here,
  // before the history fetch, closes the window in which an edit made
  // while the reply is still being generated queued a second one.
  DiscordState.markAcceptedForReply((message as Message).id);
  const timings = new PrepTimings((message as Message).createdTimestamp);

  // The trigger's own captions — the ones its history extraction and its
  // reference-image step will ask for — start now, alongside the history
  // fetch (and any wait in the queue), instead of after them.
  prefetchMessageCaptions(message as Message, localMongo);
  prefetchTriggerReferenceCaptions(message as Message, localMongo);

  // START TYPING — always restart: an existing entry may hold a dead
  // interval (sendTyping failures self-clear the timer without deleting
  // the entry), and restarting a healthy one is harmless.
  try {
    const existingTypingInterval =
      DiscordState.typingIntervals[(message as Message).channel.id];
    if (existingTypingInterval) {
      DiscordUtilityService.clearTypingInterval(existingTypingInterval);
    }
    DiscordState.typingIntervals[(message as Message).channel.id] =
      await DiscordUtilityService.startTypingInterval(
        (message as Message).channel as TextChannel,
      );
  } catch (error: unknown) {
    console.warn(
      `⚠️ [processMessage] Could not start typing: ${(error as Error).message}`,
    );
  }

  // LUPOS CHATTER ROLE — for people talking to him, not for the author
  // of a message he chose to chime in on. The role PUT and the history
  // fetch are independent REST calls: they run side by side, and both
  // have finished before the reply is built (as when they ran in turn).
  const chatterRoleGiven =
    replyMode !== "ambient" && message?.guildId === config.GUILD_ID_PRIMARY
      ? timings.time("role", async () => {
          await DiscordUtilityService.addRoleToMember(
            (message as Message).member!,
            config.ROLE_ID_BOT_CHATTER as string,
          );
          // remove after 1 minutes
          setTimeout(
            async () => {
              await DiscordUtilityService.removeRoleFromMember(
                (message as Message).member!,
                config.ROLE_ID_BOT_CHATTER as string,
              );
            },
            1 * 60 * 1000,
          );
        })
      : null;
  // Surfaces at its await below; never unhandled if the fetch throws first.
  chatterRoleGiven?.catch(() => {});

  // Fetch messages before the current one. All 500 are used: the
  // participant dossier and roster count the author's messages across
  // them, the server-context keywords are matched against them, group
  // image references rank people by them, and the piggyback session
  // needs its watermark inside them — only the extracted slice is ≤ 100.
  const fetchedMessages = await timings.time("fetch", () =>
    DiscordUtilityService.fetchMessages(
      client,
      (message as Message).channel.id,
      {
        limit: 500,
        before: (message as Message).id,
      },
    ),
  );
  await chatterRoleGiven;
  if (!fetchedMessages) {
    console.error(
      `❌ [processMessage] fetchMessages returned null — channel not in cache`,
    );
    // Clear the typing indicator we started above so it doesn't spin forever
    stopTyping((message as Message).channel.id);
    return;
  }
  const recentMessages = fetchedMessages.reverse();
  // ...and append the current message to the end
  recentMessages.set((message as Message).id, message);

  timings.markEnqueued();
  DiscordState.queuedData.push({
    message: message as Message,
    recentMessages,
    actionType: actionType || "",
    replyMode,
    timings,
  });

  if (!DiscordState.isProcessingQueue) {
    DiscordState.isProcessingQueue = true;
    // Stamp queue progress at drain start and after every item so
    // HeartbeatService can tell "one reply is hung" from "queue just
    // started after a long idle stretch".
    DiscordState.lastQueueActivityAtMs = Date.now();
    try {
      while (DiscordState.queuedData.length > 0) {
        const queuedDatum =
          DiscordState.queuedData.shift() as QueuedMessageData;
        const currentChannelId = (queuedDatum.message as Message).channel.id;
        // Follow-ups by this author in this channel may join the turn
        // while it streams (TurnSteering); whatever it took in but did not
        // answer is queued as its own turn once it is over, however it
        // ended. Ambient turns take no follow-ups.
        const steering =
          queuedDatum.replyMode === "ambient"
            ? null
            : openSteerableTurn(queuedDatum.message as Message);
        try {
          await replyMessage(queuedDatum, localMongo, steering);
        } catch (error: unknown) {
          console.error(
            `❌ [processMessage] Uncaught error in replyMessage — queue will continue processing:\n`,
            error,
          );
          // Clear typing for the failed channel so it doesn't hang
          stopTyping(currentChannelId);
        } finally {
          if (steering) {
            void requeueUnansweredFolds(client, localMongo, steering);
          }
        }
        DiscordState.lastQueueActivityAtMs = Date.now();
        // No more queued messages for this channel — clear typing indicator
        stopTypingIfChannelIdle(currentChannelId);
      }
    } finally {
      DiscordState.isProcessingQueue = false;
    }
    return;
  }
}

/**
 * Someone just showed Lupos a message he couldn't read ("Show Lupos").
 * If they had asked him about it moments ago and he answered without
 * seeing it (findAnsweredAsk), that ask goes through the gates again, now
 * that he can see what it replies to. Returns whether the ask was taken
 * up again; its turn runs in the background.
 */
async function reanswerAfterShow(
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

async function luposOnMessageCreate(
  client: Client,
  {
    mongo,
    localMongo,
  }: {
    mongo: import("mongodb").MongoClient;
    localMongo: import("mongodb").MongoClient;
  },
  message: Message,
) {
  await processMessage(client, { mongo, localMongo }, message, "CREATE");
}

async function luposOnMessageCreateCloneMessage(
  client: Client,
  {
    _mongo,
    localMongo,
  }: {
    _mongo: import("mongodb").MongoClient;
    localMongo: import("mongodb").MongoClient;
  },
  message: Message,
) {
  await DiscordUtilityService.saveMessageToMongo(message, localMongo);
}

/** Silent chat-activity gold — atomically guarded inside, so it's safe
 * even though default mode registers two messageCreate listener sets. */
async function luposOnChatActivityGold(
  _client: Client,
  _mongoClients: unknown,
  message: Message,
) {
  await ActivityGold.handleChatMessage(message);
}

async function luposOnMessageUpdateCloneMessage(
  client: Client,
  {
    _mongo,
    localMongo,
  }: {
    _mongo: import("mongodb").MongoClient;
    localMongo: import("mongodb").MongoClient;
  },
  oldMessage: Message | PartialMessage,
  newMessage: Message | PartialMessage,
) {
  await DiscordUtilityService.updateMessageInMongo(newMessage, localMongo);
}

async function luposOnMessageUpdate(
  client: Client,
  {
    mongo,
    localMongo,
  }: {
    mongo: import("mongodb").MongoClient;
    localMongo: import("mongodb").MongoClient;
  },
  oldMessage: Message | PartialMessage,
  newMessage: Message | PartialMessage,
) {
  // An edit inside a frozen piggyback session makes its bytes stale —
  // drop the session so the next trigger rebuilds from live history.
  ChannelSessionCache.invalidateIfContains(
    newMessage.channel.id,
    newMessage.id,
  );
  // …and a running turn that quotes it must not freeze its old words.
  noteMessageChanged(newMessage.channel.id, newMessage.id);
  // An edit makes the copy someone showed him ("Show Lupos") stale.
  forgetLendIfEdited(newMessage.id, newMessage.editedTimestamp ?? null);

  // Editing a message down to a laugh is a way round the laugh-only rule,
  // so a listed member's edits are checked too (the update event can be
  // partial — fetch the full message before reading its content). AutoMod
  // checks edits as well, so LaughOnlyAutoMod covers them while the
  // content is withheld.
  if (
    newMessage.guildId &&
    !newMessage.author?.bot &&
    BotSettingsService.get("USER_IDS_LAUGH_ONLY_DELETED").includes(
      newMessage.author?.id ?? "",
    )
  ) {
    const fullMessage = newMessage.partial
      ? await newMessage.fetch().catch(() => null)
      : (newMessage as Message);
    if (fullMessage && (await deleteIfLaugh(fullMessage))) return;
  }

  // Process if its author just edited the message to mention the bot
  // (never one already taken for a reply — see DiscordState.isEditANewMention)
  if (
    DiscordState.isEditANewMention(
      newMessage.id,
      newMessage.mentions.has(client.user!),
      oldMessage.mentions.has(client.user!),
      newMessage.editedTimestamp ?? null,
    )
  ) {
    // Skip if the bot already replied to this message
    const fetchedMessages = await DiscordUtilityService.fetchMessages(
      client,
      newMessage.channel.id,
      {
        limit: 100,
        after: newMessage.id,
      },
    );
    if (!fetchedMessages) return;
    const futureMessages = fetchedMessages.filter(
      (message: Message) =>
        message.author.id === client.user!.id &&
        message.reference?.messageId === newMessage.id,
    );
    if (futureMessages.size) return;
    await processMessage(
      client,
      { mongo, localMongo },
      newMessage as Message,
      "UPDATE",
    );
  } else {
    return;
  }
}

// Whenever a message is deleted in WHITEMANE, post it in the deleted-message channel
// ── Delegated to DeletedMessageLogger ───────────────────────────
async function luposOnMessageDelete(
  client: Client,
  mongo: import("mongodb").MongoClient,
  message: Message,
) {
  // handleMessageDelete forgets it in this process first (sessions, turns,
  // queued replies, right-click asks, lent copies), then archives it.
  return DeletedMessageLogger.handleMessageDelete(client, mongo, message);
}

// ── Delegated to ReactionHighlights ─────────────────────────────
async function luposOnReactionCreateQueue(
  client: Client,
  mongo: import("mongodb").MongoClient,
  reaction: MessageReaction | PartialMessageReaction,
  user: User,
) {
  return ReactionHighlights.handleReactionCreate(client, mongo, reaction, user);
}

async function luposOnReactionRemoveQueue(
  client: Client,
  mongo: import("mongodb").MongoClient,
  reaction: MessageReaction | PartialMessageReaction,
  user: User,
) {
  return ReactionHighlights.handleReactionRemove(client, mongo, reaction, user);
}

// Whenever a new member joins the server
async function luposOnGuildMemberAdd(
  client: Client,
  mongo: import("mongodb").MongoClient,
  member: GuildMember,
) {
  const functionName = "luposOnGuildMemberAdd";
  if (member.guild.id !== config.GUILD_ID_PRIMARY) return;
  console.log(...LogFormatter.memberJoinedGuild(functionName, member));

  // Kick accounts less than 4 weeks old (unless whitelisted)
  const wasKicked = await kickIfTooNew(member, functionName);
  if (wasKicked) return;

  // Assign politics mute role if user is in the muted list
  if (
    BotSettingsService.get("USER_IDS_POLITICS_MUTED").includes(member.id) &&
    config.ROLE_ID_POLITICS_MUTE
  ) {
    await DiscordUtilityService.addRoleToMember(
      member,
      config.ROLE_ID_POLITICS_MUTE,
    );
  }

  await PermanentTimeOutJob.applyOnJoin(client, member);

  // Rejoin safety net: restore the birthday role for members who already
  // picked a month. The DM prompt is sent after onboarding completes.
  await BirthdayOnboarding.syncExistingBirthday(client, member);
}

// Whenever a member is updated
async function luposOnGuildMemberUpdate(
  client: Client,
  mongo: import("mongodb").MongoClient,
  oldMember: GuildMember,
  newMember: GuildMember,
) {
  const functionName = "luposOnGuildMemberUpdate";

  // Revert bot nickname if changed in specific server
  if (
    newMember.guild.id === (config.GUILD_ID_GROBBULUS as string) &&
    newMember.id === client.user!.id
  ) {
    const expectedNickname = "Lupos";
    // Only act if nickname changed AND is not the expected name
    if (
      oldMember.nickname !== newMember.nickname &&
      newMember.nickname !== expectedNickname
    ) {
      try {
        await newMember.setNickname(expectedNickname);
        console.log(
          `[${functionName}] Bot nickname was changed to "${newMember.nickname}", reverted to "${expectedNickname}"`,
        );
      } catch (error: unknown) {
        console.error(
          `[${functionName}] Failed to revert bot nickname:`,
          error,
        );
      }
    }
  }

  if (oldMember.guild.id !== config.GUILD_ID_PRIMARY) return;

  // Kick if member now holds the forbidden role combo (Horde + Apex Legends).
  // Always check — oldMember can be a partial with an empty role cache,
  // making size-based comparisons unreliable.
  await kickIfForbiddenCombo(newMember, functionName);

  // Whenever a user completes onboarding
  const justFinished = BirthdayOnboarding.hasJustFinished(oldMember, newMember);
  if (justFinished) {
    console.log(
      ...LogFormatter.memberUpdateOnboardingComplete(functionName, newMember),
    );
    // Only refreshes the counts on the role buttons, so it never stops the rest
    await generateRolesEmbedMessage(client).catch((error: unknown) =>
      console.error(`[${functionName}] Role picker not refreshed:`, error),
    );
  } else if (!oldMember.partial || !BirthdayOnboarding.isFinished(newMember)) {
    return;
  }

  // Re-check both guards. After onboarding the member has all their chosen
  // roles; one not seen before may have joined while the bot was away.
  const freshMember = await newMember.guild.members.fetch(newMember.id);
  if (await kickIfTooNew(freshMember, functionName)) return;
  if (await kickIfForbiddenCombo(freshMember, functionName)) return;

  // DM the birthday month picker (skips bots, rejoins, closed DMs)
  if (justFinished) {
    await BirthdayOnboarding.sendBirthdayPrompt(client, freshMember);
  }
}

// ─── Button handlers (registered with ButtonRouter below) ───────

async function handleYouTubeButton(
  _client: Client,
  interaction: import("discord.js").ButtonInteraction,
) {
  const youtubeAction =
    YOUTUBE_BUTTON_ACTIONS[
      interaction.customId as keyof typeof YOUTUBE_BUTTON_ACTIONS
    ];
  if (!youtubeAction) return;
  const reply = await interaction.deferReply();
  (YouTubeService as unknown as Record<string, (...args: unknown[]) => void>)[
    youtubeAction.method
  ](...youtubeAction.args);
  await reply.delete();
}

for (const youtubeButtonId of Object.keys(YOUTUBE_BUTTON_ACTIONS)) {
  ButtonRouter.register(youtubeButtonId, handleYouTubeButton);
}

// ─── Slash-command dispatch ──────────────────────────────────────

// Per-user command cooldowns: "commandName:userId" → true while cooling down.
const commandCooldowns = new BoundedMap<string, boolean>(5000, 60 * 60 * 1000);

async function dispatchCommand(
  client: Client,
  interaction:
    | ChatInputCommandInteraction
    | MessageContextMenuCommandInteraction,
) {
  const functionName = "dispatchCommand";
  const command = commandFor(
    (
      client as Client & {
        commands: DiscordCollection<string, RegisteredCommand>;
      }
    ).commands,
    interaction,
  );

  if (!command) {
    console.error(...LogFormatter.commandNotFound(functionName, interaction));
    return;
  }

  // ── Central guards (commands opt in via their Command metadata) ──
  if (command.guildOnly && !interaction.guild) {
    await interaction.reply({
      content: "This command can only be used in a server!",
      ephemeral: true,
    });
    return;
  }

  if (command.botPermissions?.length && interaction.guild) {
    const me = interaction.guild.members.me;
    const missing = command.botPermissions.filter(
      (permission: bigint) => !me?.permissions.has(permission),
    );
    if (missing.length > 0) {
      await interaction.reply({
        content:
          "I don't have the permissions I need to run this command here!",
        ephemeral: true,
      });
      return;
    }
  }

  if (command.cooldownSeconds) {
    const cooldownKey = `${interaction.commandName}:${interaction.user.id}`;
    if (commandCooldowns.has(cooldownKey)) {
      await interaction.reply({
        content: `⏳ Slow down — you can use ${interaction.isChatInputCommand() ? `/${interaction.commandName}` : `"${interaction.commandName}"`} again shortly.`,
        ephemeral: true,
      });
      return;
    }
    commandCooldowns.set(cooldownKey, true);
    setTimeout(
      () => commandCooldowns.delete(cooldownKey),
      command.cooldownSeconds * 1000,
    );
  }

  try {
    if (isMessageCommand(command)) {
      await command.execute(
        interaction as MessageContextMenuCommandInteraction,
      );
    } else {
      await command.execute(interaction as ChatInputCommandInteraction);
    }
  } catch (error: unknown) {
    // Always log — a command failure must never be silent.
    console.log(
      ...LogFormatter.commandError(functionName, interaction, error as Error),
    );
    const errorReply = {
      content: "There was an error while executing this command!",
    };
    try {
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply(errorReply);
      } else {
        await interaction.reply({ ...errorReply, ephemeral: true });
      }
    } catch {
      // Interaction token expired — nothing more we can do.
    }
  }
}

async function luposOnInteractionCreate(
  client: Client,
  mongo: import("mongodb").MongoClient,
  interaction: Interaction,
) {
  const functionName = "luposOnInteractionCreate";
  if (interaction.isButton()) {
    await ButtonRouter.dispatch(client, interaction);
  } else if (interaction.isChatInputCommand()) {
    console.log(
      ...LogFormatter.interactionCreateCommand(functionName, interaction),
    );
    if (interaction.commandName === "ping") {
      await interaction.reply("Pong!");
      return;
    }
    await dispatchCommand(client, interaction);
  } else if (interaction.isMessageContextMenuCommand()) {
    console.log(
      ...LogFormatter.interactionCreateCommand(functionName, interaction),
    );
    await dispatchCommand(client, interaction);
  }
}

// ── Delegated to PresenceTracker ────────────────────────────────
async function luposOnPresenceUpdate(
  client: Client,
  oldPresence: Presence | null,
  newPresence: Presence,
) {
  return PresenceTracker.handlePresenceUpdate(client, oldPresence, newPresence);
}

async function luposOnGuildMemberRemove(
  client: Client,
  mongo: import("mongodb").MongoClient,
  member: GuildMember,
) {
  if (member.guild.id === (config.GUILD_ID_PRIMARY as string)) {
    if (config.CHANNEL_ID_LEAVERS) {
      const leaversLogChannel = DiscordUtilityService.getChannelById(
        client,
        config.CHANNEL_ID_LEAVERS,
      ) as TextChannel;
      if (leaversLogChannel) {
        let description = "";
        description += `Tag: <@${member.id}>\n`;
        description += `ID: \`${member.user.id}\`\n`;
        description += `Global Name: \`${member.user.globalName}\`\n`;
        description += `Username: \`${member.user.username}\`\n`;
        if (member.joinedTimestamp) {
          const joinedDateTime = TemporalHelpers.fromMillis(
            member.joinedTimestamp,
          );
          // Friday, October 14, 1983, 9:30:33 AM Eastern Daylight Time
          const joinedDate =
            TemporalHelpers.formatDateTimeHugeWithSeconds(joinedDateTime);
          description += `Joined Server: \`${joinedDate}\`\n`;
        }
        description += `Current Member Count: \`${member.guild.memberCount}\`\n`;
        const embed = new EmbedBuilder()
          .setAuthor({
            name: member.user.username,
            iconURL: member.user.displayAvatarURL(),
          })
          .setTitle(`${member.user.username} has left the server`)
          .setDescription(description)
          .setColor("#FF0000");
        // .setTimestamp()
        // .setFooter({ text: `User ID: ${member.id}`, iconURL: member.user.displayAvatarURL() });
        await leaversLogChannel.send({ embeds: [embed] });
      }
    }
  }
}

async function luposOnVoiceStateUpdate(
  client: Client,
  mongo: import("mongodb").MongoClient,
  oldState: VoiceState,
  newState: VoiceState,
) {
  if (newState.channelId) {
    if (!newState.member) return;
    console.log(...LogFormatter.memberJoinedVoiceChannel(newState));
    if (newState.member.guild.id === (config.GUILD_ID_PRIMARY as string)) {
      const voiceChatterRoleId = config.ROLE_ID_VOICE_CHATTER;
      if (voiceChatterRoleId) {
        await DiscordUtilityService.addRoleToMember(
          newState.member,
          voiceChatterRoleId,
        );
      }
    }
  } else {
    console.log(...LogFormatter.memberLeftVoiceChannel(oldState));
  }
}

async function consoleLogAllGuilds(client: Client) {
  const guilds = DiscordUtilityService.getAllGuilds(
    client,
  ) as unknown as DiscordCollection<string, Guild>;
  console.log(...LogFormatter.displayAllGuilds(guilds));
}

const DiscordService = {
  // LUPOS
  async initializeBotLupos() {
    const luposClient = DiscordWrapper.createClient(
      "lupos",
      config.LUPOS_TOKEN as string,
    );
    // Initialize MongoDB client
    await MongoService.createClient("local", config.DATABASE_URL as string);
    const mongo = MongoService.getClient(
      "local",
    ) as import("mongodb").MongoClient;
    const localMongo = mongo;
    // Moderation lists live in Mongo (seeded from env on first boot)
    await BotSettingsService.initialize();
    DiscordUtilityService.onEventClientReady(
      luposClient,
      { mongo, localMongo },
      luposOnReady as (...args: unknown[]) => void,
    );
    // ─── Data-driven event registration ─────────────────────────────
    // Each entry: [registrationMethod, ...args]
    // "mongoBoth" = { mongo, localMongo }, "mongo" = mongo only, "none" = no db arg
    const cloneEvents: [string, ...unknown[]][] = [
      [
        "onEventMessageCreate",
        { mongo, localMongo },
        luposOnMessageCreateCloneMessage,
      ],
      [
        "onEventMessageUpdate",
        { mongo, localMongo },
        luposOnMessageUpdateCloneMessage,
      ],
      // Rides the clone set so it runs in "services" and "default" modes
      // (one process only — the atomic day-doc guard covers the rest).
      ["onEventMessageCreate", { mongo, localMongo }, luposOnChatActivityGold],
    ];
    const messageEvents: [string, ...unknown[]][] = [
      ["onEventMessageCreate", { mongo, localMongo }, luposOnMessageCreate],
      ["onEventMessageUpdate", { mongo, localMongo }, luposOnMessageUpdate],
    ];
    const guildEvents: [string, ...unknown[]][] = [
      ["onEventGuildMemberAdd", mongo, luposOnGuildMemberAdd],
      ["onEventGuildMemberUpdate", mongo, luposOnGuildMemberUpdate],
      ["onEventChannelCreate", luposOnChannelCreate],
      // Same process as LaughOnlyAutoMod.start in luposOnReady.
      ["onEventAutoModerationActionExecution", LaughOnlyAutoMod.onExecution],
    ];
    const interactionEvents: [string, ...unknown[]][] = [
      ["onEventMessageReactionAdd", mongo, luposOnReactionCreateQueue],
      ["onEventMessageReactionRemove", mongo, luposOnReactionRemoveQueue],
      ["onEventInteractionCreate", mongo, luposOnInteractionCreate],
      ["onEventMessageDelete", mongo, luposOnMessageDelete],
      ["onEventPresenceUpdate", luposOnPresenceUpdate],
      ["onEventGuildMemberRemove", mongo, luposOnGuildMemberRemove],
      ["onEventVoiceStateUpdate", mongo, luposOnVoiceStateUpdate],
    ];

    // The message process holds the reply queue, the running turns and the
    // channel sessions: it must hear every delete (one message or a purge)
    // to forget what it holds, while the archive stays the other's.
    messageEvents.push(["onEventMessageDeleteForget"]);
    const EVENT_REGISTRATIONS: Record<string, [string, ...unknown[]][]> = {
      services: [...cloneEvents, ...guildEvents, ...interactionEvents],
      messages: [...messageEvents],
      default: [
        ...cloneEvents,
        ...guildEvents,
        ...messageEvents,
        ...interactionEvents,
      ],
    };

    const eventsToRegister =
      EVENT_REGISTRATIONS[mode ?? "default"] ?? EVENT_REGISTRATIONS.default;
    for (const [method, ...args] of eventsToRegister) {
      (DiscordUtilityService as Record<string, (...args: unknown[]) => void>)[
        method
      ](luposClient, ...args);
    }

    // Log readiness for message-processing modes
    if (mode !== "services") {
      console.log(...LogFormatter.readyToProcessMessages());
      console.log(...LogFormatter.readyToProcessMessageUpdates());
    }

    // Create a collection to store your commands
    (
      luposClient as Client & { commands: DiscordCollection<string, unknown> }
    ).commands = new Collection<string, unknown>();

    // Load all commands from the commands directory. Only descend into
    // directories — the folder also holds plain modules (types.ts).
    const foldersPath = path.join(import.meta.dirname, "..", "commands");
    const commandFolders = fs
      .readdirSync(foldersPath, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);

    for (const folder of commandFolders) {
      const commandsPath = path.join(foldersPath, folder);
      // Source runs directly under Node's type-stripping (no build), so
      // command files are .ts. Keep .js for safety, but never load .d.ts
      // declaration files.
      const commandFiles = fs
        .readdirSync(commandsPath)
        .filter(
          (file: string) =>
            (file.endsWith(".ts") || file.endsWith(".js")) &&
            !file.endsWith(".d.ts"),
        );

      for (const file of commandFiles) {
        const filePath = path.join(commandsPath, file);
        const command = (await import(pathToFileURL(filePath).href)).default;

        if (!command) {
          console.log(`[WARNING] Skipping ${file} — no default export found.`);
          continue;
        }

        if ("data" in command && "execute" in command) {
          (
            luposClient as Client & {
              commands: DiscordCollection<string, unknown>;
            }
          ).commands.set(command.data.name, command);
          console.log(...LogFormatter.commandLoaded(command.data.name));
        } else {
          console.error(...LogFormatter.commandFailedToLoad(command.data.name));
        }
      }
    }
  },
  async cloneMessages() {
    const luposClient = DiscordWrapper.createClient(
      "lupos",
      config.LUPOS_TOKEN as string,
    );
    await MongoService.createClient("local", config.DATABASE_URL as string);
    const localMongo = MongoService.getClient(
      "local",
    ) as import("mongodb").MongoClient;
    DiscordUtilityService.onEventClientReady(
      luposClient,
      { mongo: localMongo, localMongo },
      luposOnReadyCloneMessages as (...args: unknown[]) => void,
    );
    // Also handle deletes during scraping
    DiscordUtilityService.onEventMessageDelete(
      luposClient,
      localMongo,
      luposOnMessageDelete as (...args: unknown[]) => void,
    );
  },
  async rescrapeChannels({
    channelIds,
    guildIds,
    dateLimit,
  }: Record<string, unknown> = {}) {
    const luposClient = DiscordWrapper.createClient(
      "lupos",
      config.LUPOS_TOKEN as string,
    );
    await MongoService.createClient("local", config.DATABASE_URL as string);
    const localMongo = MongoService.getClient(
      "local",
    ) as import("mongodb").MongoClient;
    DiscordUtilityService.onEventClientReady(
      luposClient,
      { localMongo, channelIds, guildIds, dateLimit },
      luposOnReadyRescrapeChannels as (...args: unknown[]) => void,
    );
    // Register clone handlers so live messages aren't dropped when
    // Discord load-balances gateway events across the two sessions.
    DiscordUtilityService.onEventMessageCreate(
      luposClient,
      { mongo: localMongo, localMongo },
      luposOnMessageCreateCloneMessage as (...args: unknown[]) => void,
    );
    DiscordUtilityService.onEventMessageUpdate(
      luposClient,
      { mongo: localMongo, localMongo },
      luposOnMessageUpdateCloneMessage as (...args: unknown[]) => void,
    );
    DiscordUtilityService.onEventMessageDelete(
      luposClient,
      localMongo,
      luposOnMessageDelete as (...args: unknown[]) => void,
    );
  },
  async deleteDuplicateMessages() {
    const luposClient = DiscordWrapper.createClient(
      "lupos",
      config.LUPOS_TOKEN as string,
    );
    await MongoService.createClient("local", config.DATABASE_URL as string);
    const localMongo = MongoService.getClient(
      "local",
    ) as import("mongodb").MongoClient;
    DiscordUtilityService.onEventClientReady(
      luposClient,
      { mongo: localMongo, localMongo },
      luposOnReadyDeleteDuplicateMessages as (...args: unknown[]) => void,
    );
  },
  async deleteNewAccounts() {
    const luposClient = DiscordWrapper.createClient(
      "lupos",
      config.LUPOS_TOKEN as string,
    );
    DiscordUtilityService.onEventClientReady(
      luposClient,
      {},
      luposOnReadyDeleteNewAccounts as (...args: unknown[]) => void,
    );
  },
  async purgeYoungAccounts({ confirm = false }: { confirm?: boolean } = {}) {
    const luposClient = DiscordWrapper.createClient(
      "lupos",
      config.LUPOS_TOKEN as string,
    );
    // Live purge only when the CLI explicitly passed confirm=true;
    // everything else (including boot-time invocations) stays dry-run.
    DiscordUtilityService.onEventClientReady(
      luposClient,
      { dryRun: !confirm },
      luposOnReadyPurgeYoungAccounts as (...args: unknown[]) => void,
    );
  },
  async sweepForbiddenCombo({
    confirm = false,
    onlyTheseRoles = true,
  }: { confirm?: boolean; onlyTheseRoles?: boolean } = {}) {
    const luposClient = DiscordWrapper.createClient(
      "lupos",
      config.LUPOS_TOKEN as string,
    );
    // Live sweep only when the CLI explicitly passed confirm=true.
    DiscordUtilityService.onEventClientReady(
      luposClient,
      { dryRun: !confirm, onlyTheseRoles },
      luposOnReadySweepForbiddenCombo as (...args: unknown[]) => void,
    );
  },
  async initializeBotLuposReports() {
    // Create the Mongo client first — reports mode boots standalone, so no
    // other initializer has registered "local" yet.
    await MongoService.createClient("local", config.DATABASE_URL as string);
    const mongo = MongoService.getClient(
      "local",
    ) as import("mongodb").MongoClient;
    const luposClient = DiscordWrapper.createClient(
      "lupos",
      config.LUPOS_TOKEN as string,
    );
    DiscordUtilityService.onEventClientReady(
      luposClient,
      { mongo, localMongo: mongo },
      luposOnReadyReports as (...args: unknown[]) => void,
    );
  },
};

// The message gate, exported for tests (mocked discord.js objects).
export { processMessage };
// For the "Show Lupos" message command (commands/context/showLupos.ts).
export { reanswerAfterShow };

export default DiscordService;
