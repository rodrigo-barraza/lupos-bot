// ============================================================
// MessageBodyParts — a message as the parts of its envelope
// ============================================================
// Who said it, its embeds and reactions, and its attachments, voice
// transcription and sticker; and all of that as the quote inside a reply.
// ============================================================

import type { Collection as DiscordCollection, Message } from "discord.js";

import { toIsoTime } from "#root/services/discord/MessageEnvelope.ts";
import type {
  AttachmentPart,
  EmbedPart,
  ReactionsPart,
  ReplyToPart,
  StickerPart,
} from "#root/services/discord/MessageEnvelope.ts";
import {
  allPicturesOf,
  canBeShown,
  collectStickerPart,
} from "#root/services/discord/MessagePictures.ts";
import type { MessagePicture } from "#root/services/discord/MessagePictures.ts";
import utilities from "#root/utilities.ts";
import { isMessageContentWithheld } from "#root/wrappers/DiscordWrapper.ts";

export interface MessageBodyParts {
  transcription?: string;
  attachments: AttachmentPart[];
  sticker?: StickerPart;
  messageImageUrls: string[];
}

/** Display name of a message's author: server nickname > global name > username. */
export function displayNameOf(message: Message): string | undefined {
  return (
    message.member?.displayName ||
    message.author?.globalName ||
    message.author?.username ||
    undefined
  );
}

/** A message's embeds as envelope parts (title, text, fields, footer). */
export function embedPartsOf(message: Message): EmbedPart[] {
  return (message.embeds ?? []).map((embed: import("discord.js").Embed) => ({
    title: embed.title || undefined,
    description: embed.description || undefined,
    url: embed.url || undefined,
    fields: embed.fields?.length
      ? embed.fields.map(
          (field: { name: string; value: string }) =>
            `${field.name}: ${field.value}`,
        )
      : undefined,
    footer: embed.footer?.text || undefined,
  }));
}

/** A replied-to message quoted in full (its images as captions only). */
export function quotedReplyOf(
  message: Message,
  parts:
    | Pick<MessageBodyParts, "transcription" | "attachments" | "sticker">
    | undefined,
): ReplyToPart {
  return {
    id: message.id,
    author: displayNameOf(message),
    authorId: message.author?.id,
    time: toIsoTime(message.createdTimestamp),
    contentWithheld: isMessageContentWithheld(message),
    content: message.content || undefined,
    transcription: parts?.transcription,
    attachments: parts?.attachments,
    sticker: parts?.sticker,
    reactions: reactionsPartOf(message),
  };
}

/** Reactions on a message as a ReactionsPart, or undefined when there are none. */
export function reactionsPartOf(message: Message): ReactionsPart | undefined {
  if (!message.reactions?.cache?.size) return undefined;
  return {
    count: message.reactions.cache.size,
    list: utilities.formatReactions(message.reactions.cache, "inline"),
  };
}

/**
 * Video/audio/file attachments get envelope parts with URL handles so
 * the model can reach them with tools (trim_video, remix_audio, read_url
 * for text files, …) — without this, non-image media is invisible in the
 * transcript.
 */
export function filePartsOf(message: Message): AttachmentPart[] {
  const attachments: AttachmentPart[] = [];
  for (const attachment of message.attachments?.values() ?? []) {
    if (attachment.contentType?.startsWith("image/")) continue;
    const mediaKind = attachment.contentType?.startsWith("video/")
      ? "video"
      : attachment.contentType?.startsWith("audio/")
        ? "audio"
        : "file";
    const mediaUrl = attachment.proxyURL || attachment.url;
    attachments.push({
      kind: mediaKind,
      description: attachment.name || undefined,
      ...(attachment.size
        ? { sizeMb: (attachment.size / 1024 / 1024).toFixed(2) }
        : {}),
      ...(mediaUrl?.startsWith("http") ? { url: mediaUrl } : {}),
    });
  }
  return attachments;
}

/**
 * Collect the structured body parts of a message — voice transcription,
 * image attachments, and sticker — from the pre-computed per-message
 * collections. A picture that has no caption still gets its line, by
 * name and link. Also returns the raw image URLs so the caller can
 * attach them to the ChatMessage for multimodal vision.
 */
export async function collectMessageBodyParts(
  message: Message,
  messagesTranscriptionsCollection: DiscordCollection<
    string,
    DiscordCollection<string, { transcription: string }>
  >,
  messagesImagesCollection: DiscordCollection<
    string,
    DiscordCollection<string, MessagePicture>
  >,
  localMongo: import("mongodb").MongoClient,
): Promise<MessageBodyParts> {
  const transcriptionsCollection = messagesTranscriptionsCollection.get(
    message.id,
  );
  const transcription = transcriptionsCollection?.size
    ? transcriptionsCollection.values().next().value?.transcription || undefined
    : undefined;

  const attachments: AttachmentPart[] = [];
  const messageImageUrls: string[] = [];
  const pictures = allPicturesOf(
    message,
    messagesImagesCollection.get(message.id),
  );
  for (const { url, caption, name, outcome } of pictures) {
    attachments.push({
      kind: "image",
      ...(caption ? { caption } : { description: name }),
      // http(s) only — data: URIs are pixels-only context, no text handle
      ...(url?.startsWith("http") ? { url } : {}),
    });
    if (canBeShown({ outcome })) messageImageUrls.push(url);
  }

  // Images are covered above;
  // voice messages keep their <transcription> for content, the audio part
  // adds the handle.
  attachments.push(...filePartsOf(message));

  const sticker = await collectStickerPart(message, localMongo);
  return { transcription, attachments, sticker, messageImageUrls };
}
