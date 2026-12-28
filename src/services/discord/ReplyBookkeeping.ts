// ============================================================
// ReplyBookkeeping: what is kept of an answer once it is given
// ============================================================
// None of it may cost anyone an answer: what is written to a database is
// not waited for, and a failure is only logged.
// ============================================================

import type { Message, TextChannel } from "discord.js";
import type { MongoClient } from "mongodb";

import { MONGO_DB_NAME } from "#root/constants.ts";
import type { ChatMessage } from "#root/services/AIService.ts";
import CurrentService from "#root/services/CurrentService.ts";
import PrismService from "#root/services/PrismService.ts";
import ChannelSessionCache from "#root/services/discord/ChannelSessionCache.ts";
import type { extractContentFromMessages } from "#root/services/discord/ConversationExtractor.ts";
import { recordImageRules } from "#root/services/discord/ImageRules.ts";
import {
  buildMemoryParticipants,
  isVisibleToEveryone,
} from "#root/services/discord/MemoryExtraction.ts";
import { buildMessageAnnotation } from "#root/services/discord/MessageEnvelope.ts";
import type { AttachmentPart } from "#root/services/discord/MessageEnvelope.ts";
import type {
  GeneratedReply,
  TurnUsage,
} from "#root/services/discord/GeneratedReply.ts";
import { recordDrawingCast } from "#root/services/looks/DrawingCasts.ts";
import type { TransformedPrismResponse } from "#root/types/prism.ts";

/**
 * Keep what a later edit of the picture this reply posted must know: its
 * in-world rules and who is in it, keyed to the message that carries it.
 * Fire-and-forget: a failed write loses that for one picture, never the
 * reply.
 */
export function keepPostedPicture(
  mongo: MongoClient,
  sentMessages: Message[],
  {
    imageRules,
    image,
    imageRuleParentIds = [],
    castUserIds = [],
  }: GeneratedReply,
): void {
  if (!imageRules && !castUserIds.length) return;
  const carrier = sentMessages.find((sentMessage) =>
    sentMessage.attachments?.some((attachment) =>
      Boolean(attachment.contentType?.startsWith("image/")),
    ),
  );
  if (!carrier) return;
  const notKept = (what: string) => (error: unknown) =>
    console.warn(
      `⚠️ [DiscordService] Could not keep ${what} for ${carrier.id}: ${(error as Error)?.message ?? error}`,
    );
  if (imageRules) {
    recordImageRules(
      mongo,
      carrier,
      imageRules,
      image as Buffer | null,
      imageRuleParentIds,
    ).catch(notKept("image rules"));
  }
  if (castUserIds.length) {
    recordDrawingCast(
      mongo,
      carrier,
      castUserIds,
      image as Buffer | null,
    ).catch(notKept("who was drawn"));
  }
}

/**
 * Session bookkeeping after the bot's reply lands in Discord: mark the
 * posted message ids as already-represented (the frozen assistant turn
 * carries their raw text), and freeze a <message-annotation> turn for
 * any posted media so its URL handles stay reachable for follow-up
 * tool chains (rotate/trim/remix) without re-processing the message.
 */
export function recordSessionReplyPosts(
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

/**
 * One answered message in MetricsMessageGeneration, the activity endpoint's
 * count of Discord replies: a posted reply and a reaction-only answer alike.
 * Not awaited by the queue, and never throws: losing a count costs no one
 * an answer.
 */
export async function recordReplyMetrics(
  localMongo: MongoClient,
  message: Message,
  spent: TurnUsage | undefined,
): Promise<void> {
  try {
    await localMongo
      .db(MONGO_DB_NAME)
      .collection("MetricsMessageGeneration")
      .insertOne({
        models: spent?.model ?? "",
        provider: spent?.provider ?? "",
        usage: spent?.usage ?? null,
        costDollars: spent?.estimatedCost ?? null,
        guildId: message.guild?.id || "DM",
        guildName: message.guild?.name || "DM",
        channel: (message.channel as TextChannel)?.name || "DM",
        channelId: message.channel?.id || "DM",
        messageId: message.id,
        userId: message.author?.id,
        userName: message.author?.username,
        content: message.cleanContent,
      });
  } catch (error: unknown) {
    console.warn(
      `📉 [DiscordService] Reply metrics for ${message.id} not recorded: ${String(error)}`,
    );
  }
}

/**
 * Fire-and-forget memory extraction from the conversation — only where
 * @everyone can read along, so nothing said in a private channel
 * resurfaces as a "memory" somewhere public.
 */
export function rememberConversation(
  message: Message,
  conversation: ChatMessage[],
  {
    participantsCollection,
    memberMentionsCollection,
  }: Pick<
    Awaited<ReturnType<typeof extractContentFromMessages>>,
    "participantsCollection" | "memberMentionsCollection"
  >,
): void {
  const guildId = message.guildId;
  if (
    guildId &&
    conversation?.length > 0 &&
    isVisibleToEveryone(message.channel)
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
        channelId: message.channel?.id || "",
        messages: recentUserMessages,
        participants: memoryParticipants,
        sourceMessageId: message.id,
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
}
