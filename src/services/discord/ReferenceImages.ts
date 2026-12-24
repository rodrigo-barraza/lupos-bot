// ============================================================
// ReferenceImages — the numbered pictures a turn is about
// ============================================================
// The pictures sent with the message being answered: its own, the one it
// replies to, the ones further up the reply chain, the avatars and emojis
// it names. Prism pairs line N of the <attached-reference-images> block
// with picture N of that turn, for the model and for generate_image
// alike, so both are written from one list here. A picture that is sent
// but not listed moves every name after it onto the wrong picture.
// ============================================================

import type { Attachment, Embed, Message } from "discord.js";

import type { ChatMessage } from "#root/services/AIService.ts";
import { buildReferenceImagesBlock } from "#root/services/discord/MessageEnvelope.ts";
import type { MessagePicture } from "#root/services/discord/MessagePictures.ts";
import { allPicturesOf } from "#root/services/discord/MessagePictures.ts";
import { earlierChainImages } from "#root/services/discord/ReplyChainImages.ts";
import type { KnownMessages } from "#root/services/discord/ReplyChainImages.ts";
import {
  guardedFetch,
  readCapped,
  RefusedUrlError,
} from "#root/utilities/GuardedFetch.ts";

const CLIP_TIMEOUT_MS = 15_000;
const CLIP_MAX_BYTES = 25 * 1024 * 1024;
/** A caption beside its picture names it; the picture says the rest. */
const CAPTION_MAX_CHARS = 200;

export interface ReferenceImage {
  /** What the model is shown: a link, or a data: URI. */
  url: string;
  label: string;
  caption?: string;
  /** The link image tools can open, when `url` is a data: URI. */
  handle?: string;
}

/** The pictures looked up for each message of the turn, by message id. */
export type PicturesByMessage = {
  get(messageId: string):
    | {
        values(): Iterable<MessagePicture>;
        size: number;
      }
    | undefined;
};

/** Add a reference unless its picture is already in the list. */
export function addReference(
  references: ReferenceImage[],
  reference: ReferenceImage,
): void {
  if (references.some(({ url }) => url === reference.url)) return;
  references.push(reference);
}

function isVideo(attachment: Attachment): boolean {
  return !!attachment.contentType?.startsWith("video/");
}

/**
 * Every picture and video the message itself carries. Videos are passed
 * by link exactly like a GIF: Prism fetches them and Gemini reads video,
 * so no frame is extracted here.
 */
function ownReferences(
  message: Message,
  pictures: PicturesByMessage,
): ReferenceImage[] {
  const attachments = [...(message.attachments?.values() ?? [])];
  const attached = new Set(attachments.map(({ url }) => url));
  return [
    ...allPicturesOf(message, pictures.get(message.id) as never)
      .filter(({ unreadable }) => !unreadable)
      .map(({ url, caption }) => ({
        url,
        caption,
        label: attached.has(url)
          ? "Attached image from message"
          : "Image linked in message",
      })),
    ...attachments
      .filter(isVideo)
      .map(({ url }) => ({ url, label: "Attached video from message" })),
  ];
}

/** An animation's first frame as a data: URI, or null when it is not one. */
async function firstFrameOf(videoUrl: string): Promise<string | null> {
  const response = await guardedFetch(videoUrl, {
    signal: AbortSignal.timeout(CLIP_TIMEOUT_MS),
  });
  const contentType = response.headers.get("content-type") ?? "";
  if (!response.ok || !/gif|image/.test(contentType)) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const { default: sharp } = await import("sharp");
  const frame = await sharp(await readCapped(response, CLIP_MAX_BYTES), {
    animated: false,
  })
    .png()
    .toBuffer();
  return `data:image/png;base64,${frame.toString("base64")}`;
}

/**
 * The picture of the first embed that has one: his own drawings come as
 * embeds, and a Tenor or Giphy GIF has a thumbnail or only a video, whose
 * first frame is shown instead.
 */
async function embeddedReference(
  embeds: Embed[],
  label: string,
): Promise<ReferenceImage | null> {
  for (const { image, thumbnail, video } of embeds) {
    const still =
      image?.proxyURL || image?.url || thumbnail?.proxyURL || thumbnail?.url;
    if (still) return { url: still, label: `${label} (embedded)` };
    const videoUrl = video?.proxyURL || video?.url;
    if (!videoUrl) continue;
    try {
      const frame = await firstFrameOf(videoUrl);
      if (frame) {
        return {
          url: frame,
          label: `${label} (embedded, first frame)`,
          handle: videoUrl,
        };
      }
    } catch (error: unknown) {
      console.warn(
        `🖼️ [ReferenceImages] No first frame: ${(error as Error).message}`,
      );
      // Prism would open the link from inside the same network.
      if (error instanceof RefusedUrlError) return null;
    }
    return { url: videoUrl, label: `${label} (embedded)` };
  }
  return null;
}

/**
 * The picture of the message being replied to. Its label says so outright,
 * so the model binds "it" and "this" to it and not to a better-described
 * avatar.
 */
async function repliedToReference(
  reference: Message,
  pictures: PicturesByMessage,
  botId: string,
): Promise<ReferenceImage | null> {
  const label =
    reference.author?.id === botId
      ? "THE IMAGE BEING DISCUSSED (from the replied-to message, posted by you)"
      : "THE IMAGE BEING DISCUSSED (from the replied-to message)";
  for (const picture of pictures.get(reference.id)?.values() ?? []) {
    if (picture.unreadable) continue;
    return { url: picture.url, caption: picture.caption, label };
  }
  // Older than the messages looked up for this turn.
  const attachments = [...(reference.attachments?.values() ?? [])];
  const image = attachments.find((attachment) =>
    attachment.contentType?.startsWith("image/"),
  );
  if (image) return { url: image.proxyURL || image.url, label };
  const video = attachments.find(isVideo);
  if (video) {
    return {
      url: video.proxyURL || video.url,
      label: "Replied-to message video",
    };
  }
  return embeddedReference(reference.embeds ?? [], label);
}

/**
 * The pictures the message brings itself: its own, the one it replies to,
 * and the ones further up the reply chain, so a remix of a remix can
 * combine every image of the gag. `sourceIds` are the messages the last
 * two came from, whose in-world rules this turn must keep.
 */
export async function messageReferences({
  message,
  repliedTo,
  pictures,
  history,
  botId,
}: {
  message: Message;
  repliedTo: Message | null;
  pictures: PicturesByMessage;
  history: KnownMessages;
  botId: string;
}): Promise<{ references: ReferenceImage[]; sourceIds: string[] }> {
  const references: ReferenceImage[] = [];
  const add = (reference: ReferenceImage) =>
    addReference(references, reference);
  const repliedToId = message.reference?.messageId;
  const sourceIds = repliedToId ? [repliedToId] : [];
  ownReferences(message, pictures).forEach(add);
  if (repliedTo) {
    const replied = await repliedToReference(repliedTo, pictures, botId);
    if (replied) add(replied);
    for (const { url, label, messageId } of await earlierChainImages(
      repliedTo,
      botId,
      history,
    )) {
      sourceIds.push(messageId);
      add({ url, label });
    }
  }
  return { references, sourceIds };
}

/** Text that keeps to its own line of the numbered block. */
function oneLine(text: string, maxChars = Infinity): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > maxChars ? `${line.slice(0, maxChars - 1)}…` : line;
}

/**
 * The numbered block describing the references. The link rides along so
 * the agent has a handle to pass to image tools (data: URIs are left out
 * by the block builder).
 */
export function referencesBlock(references: ReferenceImage[]): string | null {
  return buildReferenceImagesBlock(
    references.map(({ url, label, caption, handle }) => ({
      label: oneLine(label),
      caption: caption && oneLine(caption, CAPTION_MAX_CHARS),
      url: handle ?? url,
    })),
  );
}

/**
 * The conversation with the references on its last user turn: that turn's
 * pictures become exactly the listed ones, in the listed order. The turn
 * is replaced, never edited — it may belong to the frozen session.
 */
export function attachReferences(
  conversation: ChatMessage[],
  references: ReferenceImage[],
): ChatMessage[] {
  const index = conversation.findLastIndex(({ role }) => role === "user");
  if (index === -1 || references.length === 0) return conversation;
  const turn = conversation[index];
  const listed = [...references];
  for (const url of turn.images ?? []) {
    addReference(listed, { url, label: "Image from message" });
  }
  return conversation.with(index, {
    ...turn,
    images: listed.map(({ url }) => url),
    content: `${turn.content}\n\n${referencesBlock(listed)}`,
  });
}
