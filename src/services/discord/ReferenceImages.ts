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
import type { MongoClient } from "mongodb";

import type { AskedFor, ChatMessage } from "#root/services/AIService.ts";
import {
  buildReferenceImagesBlock,
  isEnvelopeOf,
} from "#root/services/discord/MessageEnvelope.ts";
import {
  allPicturesOf,
  canBeShown,
  describePictures,
} from "#root/services/discord/MessagePictures.ts";
import type {
  MessagePicture,
  PicturesByMessage,
} from "#root/services/discord/MessagePictures.ts";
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

/**
 * One picture the turn is about; `url` is what the model is shown, a link
 * or a data: URI. One that cannot be shown (canBeShown) stays in the list,
 * so nothing adds it back, but is neither named nor sent.
 */
export interface ReferenceImage extends MessagePicture {
  label: string;
  /** The link image tools can open, when `url` is a data: URI. */
  handle?: string;
}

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
    ...allPicturesOf(message, pictures.get(message.id)).map(
      ({ url, caption, outcome }) => ({
        url,
        caption,
        outcome,
        label: attached.has(url)
          ? "Attached image from message"
          : "Image linked in message",
      }),
    ),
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
  const { url, caption, outcome } =
    allPicturesOf(reference, pictures.get(reference.id)).find(canBeShown) ?? {};
  if (url) return { url, caption, outcome, label };
  const video = [...(reference.attachments?.values() ?? [])].find(isVideo);
  if (video) {
    return {
      url: video.proxyURL || video.url,
      label: "Replied-to message video",
    };
  }
  return embeddedReference(reference.embeds ?? [], label);
}

/** A message some of the turn's pictures came from. */
export interface SourceMessage {
  messageId: string;
  /** Those of its pictures that may be a drawing of his posted anew. */
  uploads: Attachment[];
}

/** Where the pictures at `urls` came from: never the ones beside them. */
function sourceOf(
  carrier: Message,
  urls: string[],
  botId: string,
): SourceMessage {
  const files =
    carrier.author?.id === botId
      ? []
      : [...(carrier.attachments?.values() ?? [])];
  return {
    messageId: carrier.id,
    uploads: files.filter(({ url }) => urls.includes(url)),
  };
}

/**
 * The pictures the message brings itself: its own, the one it replies to,
 * and the ones further up the reply chain, so a remix of a remix can
 * combine every image of the gag. `sources` say where each came from, for
 * the in-world rules this turn must keep, those that win first: the picture
 * replied to, the ones above it, then the message's own.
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
}): Promise<{
  references: ReferenceImage[];
  sources: SourceMessage[];
}> {
  const references: ReferenceImage[] = [];
  const add = (reference: ReferenceImage) =>
    addReference(references, reference);
  const repliedToId = message.reference?.messageId;
  const sources: SourceMessage[] = [];
  const addSource = (carrier: Message, urls: string[]) =>
    sources.push(sourceOf(carrier, urls, botId));
  const own = ownReferences(message, pictures);
  own.forEach(add);
  if (repliedTo) {
    const replied = await repliedToReference(repliedTo, pictures, botId);
    if (replied) add(replied);
    addSource(repliedTo, replied ? [replied.url] : []);
    for (const { carrier, ...picture } of await earlierChainImages(
      repliedTo,
      botId,
      history,
      pictures,
    )) {
      addSource(carrier, [picture.url]);
      add(picture);
    }
  } else if (repliedToId) {
    sources.push({ messageId: repliedToId, uploads: [] });
  }
  addSource(
    message,
    own.map(({ url }) => url),
  );
  return { references, sources };
}

/**
 * Look up the references nobody has looked up yet: each gets its caption,
 * or the reason it has none.
 */
export async function lookUpReferences(
  references: ReferenceImage[],
  localMongo: MongoClient,
  askedFor: AskedFor,
): Promise<void> {
  const unknown = references.filter(
    ({ caption, outcome }) => !caption && !outcome,
  );
  const found = await describePictures(
    unknown.map(({ url }) => url),
    localMongo,
    { ...askedFor, shown: true },
  );
  for (const [index, reference] of unknown.entries()) {
    const { caption, outcome }: MessagePicture = found[index];
    Object.assign(reference, { caption, outcome });
  }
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
    references.filter(canBeShown).map(({ url, label, caption, handle }) => ({
      label: oneLine(label),
      caption: caption && oneLine(caption, CAPTION_MAX_CHARS),
      url: handle ?? url,
    })),
  );
}

/**
 * The conversation with the references on the turn of the message being
 * answered: that turn's pictures become exactly the listed ones, in the
 * listed order. The turn is replaced, never edited — it may belong to the
 * frozen session. Without such a turn they get one of their own: on
 * someone else's they would pass for that person's.
 */
export function attachReferences(
  conversation: ChatMessage[],
  references: ReferenceImage[],
  messageId: string,
): ChatMessage[] {
  if (references.length === 0) return conversation;
  const index = conversation.findLastIndex(
    ({ role, content }) =>
      role === "user" && isEnvelopeOf(content ?? "", messageId),
  );
  const turn = conversation[index] ?? { role: "user" as const, content: "" };
  const listed = [...references];
  for (const url of turn.images ?? []) {
    addReference(listed, { url, label: "Image from message" });
  }
  const block = referencesBlock(listed);
  const attached: ChatMessage = {
    ...turn,
    images: listed.filter(canBeShown).map(({ url }) => url),
    content: [turn.content, block].filter(Boolean).join("\n\n"),
  };
  if (index !== -1) return conversation.with(index, attached);
  return block ? [...conversation, attached] : conversation;
}
