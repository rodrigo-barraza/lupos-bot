// ============================================================
// ConversationTurns — the turns the messages become
// ============================================================
// A member's message is a user turn holding its <discord-message>
// envelope, with what it replies to quoted inside. The bot's own is an
// assistant turn of exactly what it said, with the rest in an annotation.
// ============================================================

import type { Message } from "discord.js";

import type { ChatMessage } from "#root/services/AIService.ts";
import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import type {
  Extraction,
  MessageProcessingData,
} from "#root/services/discord/Extraction.ts";
import { withLentContent } from "#root/services/discord/LentMessages.ts";
import {
  collectMessageBodyParts,
  displayNameOf,
  embedPartsOf,
  filePartsOf,
  quotedReplyOf,
  reactionsPartOf,
} from "#root/services/discord/MessageBodyParts.ts";
import type { MessageBodyParts } from "#root/services/discord/MessageBodyParts.ts";
import {
  buildDiscordMessageEnvelope,
  buildMessageAnnotation,
  toIsoTime,
} from "#root/services/discord/MessageEnvelope.ts";
import type {
  AttachmentPart,
  ReplyToPart,
} from "#root/services/discord/MessageEnvelope.ts";
import type { MessagePicture } from "#root/services/discord/MessagePictures.ts";
import {
  chainIdsOf,
  REPLY_CHAIN_DEPTH,
} from "#root/services/discord/ReplyChainImages.ts";
import { isMessageContentWithheld } from "#root/wrappers/DiscordWrapper.ts";
import { withoutReceipts } from "#root/services/looks/LookReceipt.ts";

/** What a member's message says, and what it replies to. */
interface CollectedParts {
  repliedMessage?: Message;
  bodyParts: MessageBodyParts;
  /** Only for a replied-to message that has to be quoted. */
  repliedParts?: MessageBodyParts;
  earlierReplies?: ReplyToPart;
}

const collectBodyParts = (
  { content, localMongo }: Extraction,
  bodyMessage: Message,
) =>
  collectMessageBodyParts(
    bodyMessage,
    content.messagesTranscriptionsCollection,
    content.messagesImagesCollection,
    localMongo,
  );

/** What `from` replies to, and up to `depth` links in all above it. */
async function earlierLinks(
  extraction: Extraction,
  from: Message,
  depth: number,
): Promise<ReplyToPart | undefined> {
  const { message, recentMessages, inContextMessageIds } = extraction;
  const id = from.reference?.messageId;
  if (!id || depth <= 0) return undefined;
  const known = recentMessages.get(id);
  if (inContextMessageIds.has(id)) {
    return {
      id,
      author: known ? displayNameOf(known) : undefined,
      authorId: known?.author?.id,
      inContext: true,
      contentWithheld: known ? isMessageContentWithheld(known) : undefined,
    };
  }
  const channel = from.channel ?? message.channel;
  const found: Message | null | undefined =
    known ??
    channel?.messages.cache.get(id) ??
    (await channel?.messages.fetch(id).catch((error: Error) => {
      console.log(`Could not fetch earlier reply ${id}:`, error.message);
      return null;
    }));
  if (!found) return { id, deleted: true };
  const parent = withLentContent(found);
  const [parts, earlier] = await Promise.all([
    collectBodyParts(extraction, parent),
    earlierLinks(extraction, parent, depth - 1),
  ]);
  return { ...quotedReplyOf(parent, parts), replyTo: earlier };
}

/** The parts of a member's message and of what it replies to. */
async function collectParts(
  extraction: Extraction,
  { recentMessage, repliedMessage }: MessageProcessingData,
  chainIds: Set<string>,
): Promise<CollectedParts> {
  const quotesReply =
    !!recentMessage.reference?.messageId &&
    !!repliedMessage &&
    !extraction.inContextMessageIds.has(repliedMessage.id);
  const [bodyParts, repliedParts, earlierReplies] = await Promise.all([
    collectBodyParts(extraction, recentMessage),
    quotesReply ? collectBodyParts(extraction, repliedMessage) : undefined,
    quotesReply && chainIds.has(recentMessage.id)
      ? earlierLinks(extraction, repliedMessage, REPLY_CHAIN_DEPTH)
      : undefined,
  ]);
  return { repliedMessage, bodyParts, repliedParts, earlierReplies };
}

/** The bot's own images: described, or by the name they were posted with. */
function ownImageParts(
  recentMessage: Message,
  pictures: { values(): Iterable<MessagePicture> } | undefined,
): AttachmentPart[] {
  // Attachment metadata from the bot's own uploads
  const imageAttached = recentMessage.attachments?.find(
    (attachment: import("discord.js").Attachment) =>
      attachment.contentType?.includes("image"),
  );
  const dimensions =
    imageAttached?.width && imageAttached?.height
      ? `${imageAttached.width}x${imageAttached.height}`
      : undefined;
  const sizeMb = imageAttached?.size
    ? (imageAttached.size / 1024 / 1024).toFixed(2)
    : undefined;

  // Vision captions for the bot's own attachments (populated by the
  // captioning queued in the first pass, keyed by message id).
  const botImages: { caption?: string; url?: string }[] = [
    ...(pictures?.values() ?? []),
  ].map((imageObject) => ({
    caption: imageObject.caption,
    ...(imageObject.url?.startsWith("http") ? { url: imageObject.url } : {}),
  }));

  // Uploader-provided description — for the bot's own generated
  // images this is the generate_image prompt set at upload time.
  const imageDescription = imageAttached
    ? imageAttached.description ||
      imageAttached.title ||
      imageAttached.name.replace(/[_-]/g, " ")
    : undefined;

  if (botImages.length) {
    return botImages.map((botImage, captionIndex: number) => ({
      kind: "image",
      caption: botImage.caption,
      ...(botImage.url ? { url: botImage.url } : {}),
      ...(captionIndex === 0
        ? { description: imageDescription, dimensions, sizeMb }
        : {}),
    }));
  }
  if (!imageAttached) return [];
  return [
    {
      kind: "image",
      caption: imageDescription,
      dimensions,
      sizeMb,
      ...(imageAttached.url ? { url: imageAttached.url } : {}),
    },
  ];
}

/**
 * Assistant turns carry exactly what the bot said. Platform-side
 * context (embeds, reactions, vision captions of the bot's own
 * attachments) goes into a separate <message-annotation> turn so
 * the model never sees structure it didn't author in its own turns.
 */
function botTurnsOf(
  { content }: Extraction,
  recentMessage: Message,
): ChatMessage[] {
  const turns: ChatMessage[] = [];
  // Media-only bot posts get NO assistant turn — a contentless
  // assistant message adds nothing (the annotation below carries the
  // attachment context), and prism's harness strips empty assistant
  // turns on some iterations but not others, which mutates history
  // bytes mid-session and busts the provider prompt cache.
  // A look's receipt is the code's line, not something he said.
  const said = withoutReceipts(recentMessage.content ?? "");
  if (said.trim()) {
    turns.push({
      role: "assistant",
      name: DiscordUtilityService.getUsernameNoSpaces(recentMessage),
      content: said,
    });
  }

  const annotation = buildMessageAnnotation({
    forId: recentMessage.id,
    attachments: [
      ...ownImageParts(
        recentMessage,
        content.messagesImagesCollection.get(recentMessage.id),
      ),
      // The bot's own video/audio/file uploads (trim_video clips, audio
      // remixes) — URL handles so follow-up edits can chain on them.
      ...filePartsOf(recentMessage),
    ],
    embeds: embedPartsOf(recentMessage),
    reactions: reactionsPartOf(recentMessage),
  });
  if (annotation) {
    // Platform-generated context, not user input — system role, same
    // as Prism's own mid-conversation injections. Providers without
    // mid-turn system support demote it on the wire (the
    // <message-annotation> tag remains the signal), and it stays
    // out of user-facing paths like memory extraction.
    turns.push({
      role: "system",
      content: annotation,
    });
  }
  return turns;
}

/** What a member's message replies to: named, referred to, or quoted. */
function replyToPartOf(
  { inContextMessageIds }: Extraction,
  recentMessage: Message,
  { repliedMessage, repliedParts, earlierReplies }: CollectedParts,
): ReplyToPart | undefined {
  if (!recentMessage.reference?.messageId) return undefined;
  if (!repliedMessage) {
    return {
      id: recentMessage.reference.messageId,
      deleted: true,
    };
  }
  if (inContextMessageIds.has(repliedMessage.id)) {
    // The quoted message is already in this window verbatim —
    // reference it by id instead of duplicating its content.
    return {
      id: repliedMessage.id,
      author: displayNameOf(repliedMessage),
      authorId: repliedMessage.author?.id,
      inContext: true,
      contentWithheld: isMessageContentWithheld(repliedMessage),
    };
  }
  // Reply image URLs are context, not part of the current
  // message — captions are included, images not re-attached.
  return {
    ...quotedReplyOf(repliedMessage, repliedParts),
    replyTo: earlierReplies,
  };
}

/** User message → <discord-message> envelope */
function memberTurnOf(
  extraction: Extraction,
  messageData: MessageProcessingData,
  parts: CollectedParts,
): ChatMessage {
  const { recentMessage, user, userMessageXofY, sequentialUserMessages } =
    messageData;
  const { bodyParts } = parts;

  // Every message carries its reactions: they show how the room took
  // it (which joke landed, who was piled on). A bribe still counts
  // only on the message he answers — the persona's bribe rule says so.
  const envelopeContent = buildDiscordMessageEnvelope({
    id: recentMessage.id,
    author: displayNameOf(recentMessage) || user.username,
    authorUsername: user.username,
    authorId: user.id,
    time: toIsoTime(recentMessage.createdTimestamp),
    sequence: { index: userMessageXofY, total: sequentialUserMessages },
    edited: !!recentMessage.editedTimestamp,
    contentWithheld: isMessageContentWithheld(recentMessage),
    replyTo: replyToPartOf(extraction, recentMessage, parts),
    content: recentMessage.content || undefined,
    transcription: bodyParts.transcription,
    attachments: bodyParts.attachments,
    sticker: bodyParts.sticker,
    reactions: reactionsPartOf(recentMessage),
  });

  const msgEntry: ChatMessage = {
    role: "user",
    name: DiscordUtilityService.getUsernameNoSpaces(recentMessage),
    content: envelopeContent,
  };
  // Attach image URLs to this specific message for multimodal vision
  if (bodyParts.messageImageUrls.length > 0) {
    msgEntry.images = bodyParts.messageImageUrls;
  }
  return msgEntry;
}

/**
 * Build the conversation with all collected data. `repliesMap` holds the
 * replied-to messages that were fetched, by the id of the replying one.
 */
export async function addConversationTurns(
  extraction: Extraction,
  messages: MessageProcessingData[],
  repliesMap: Record<string, Message>,
): Promise<void> {
  const { message, recentMessages, inContextMessageIds, content } = extraction;
  // The reply chain of the message Lupos answers: a reply to a reply to
  // a reply is one exchange, and the question ("@Lupos which time did
  // they agree on?") is usually about its earlier links. Walk the
  // in-window part of the chain from the trigger; from the first message
  // whose parent lies outside the window, quote up to REPLY_CHAIN_DEPTH
  // earlier links nested inside its <replying-to>.
  const chainIds = chainIdsOf(message, (id) =>
    inContextMessageIds.has(id) ? recentMessages.get(id) : undefined,
  );
  // Body parts of every user message (and of each replied-to message
  // that is not already in context) — collected concurrently: a
  // sticker is a caption lookup (download + Mongo), and one per
  // message in turn used to add up.
  const collected = await Promise.all(
    messages.map(async (messageData) => {
      if (messageData.isBot) return null;
      const repliedMessage =
        messageData.repliedMessage || repliesMap[messageData.recentMessage.id];
      return collectParts(
        extraction,
        { ...messageData, repliedMessage },
        chainIds,
      );
    }),
  );

  for (const [messageIndex, messageData] of messages.entries()) {
    const { recentMessage } = messageData;
    content.representedMessageIds.push(recentMessage.id);
    const parts = collected[messageIndex];
    if (parts) {
      content.conversation.push(memberTurnOf(extraction, messageData, parts));
    } else {
      content.conversation.push(...botTurnsOf(extraction, recentMessage));
    }
  }
}
