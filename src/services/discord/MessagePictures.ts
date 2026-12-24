// ============================================================
// MessagePictures — what there is to look at in a message
// ============================================================
// Attached and linked images, custom emojis, the sticker, and the
// author's avatar, each with its link and, where the vision model
// described it, its caption. A picture nobody could describe keeps its
// place: he is told it is there and shown it, only without the words.
// ============================================================

import { Collection } from "discord.js";
import type { Message, GuildMember, User } from "discord.js";

import AIService from "#root/services/AIService.ts";
import type {
  CaptionMapObject,
  CaptionOptions,
  PictureFailure,
} from "#root/services/AIService.ts";
import type { StickerPart } from "#root/services/discord/MessageEnvelope.ts";
import utilities from "#root/utilities.ts";

/** One picture of a message, as the prompt shows it. */
export interface MessagePicture {
  url: string;
  /** Missing when it could not be described. */
  caption?: string;
  /**
   * How its lookup ended when that brought no caption: there is nothing to
   * look at behind the link, or it was not described in time. Absent when
   * nobody has looked it up.
   */
  outcome?: PictureFailure | "undescribed";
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

/** Whether there is something to look at behind the picture's link. */
export function canBeShown({ outcome }: Pick<MessagePicture, "outcome">) {
  return outcome !== "unreadable" && outcome !== "refused";
}

/** One message's pictures with their captions, in the order given. */
export async function describePictures(
  imageUrls: string[],
  localMongo: import("mongodb").MongoClient,
  options: CaptionOptions = {},
): Promise<(MessagePicture | CaptionMapObject)[]> {
  if (!imageUrls.length) return [];
  const { imagesMap, failed } = await AIService.captionImages(
    imageUrls,
    localMongo,
    "IMAGE",
    options,
  );
  const captioned = new Map(
    [...imagesMap.values()].map((picture) => [picture.url, picture]),
  );
  return imageUrls.map(
    (url) =>
      captioned.get(url) ?? {
        url,
        outcome: failed?.get(url) ?? "undescribed",
      },
  );
}

/**
 * The most pictures a request can count on being seen: Gemini keeps the 14
 * newest, and the ones a message is about come after all of these.
 */
const PICTURES_SEEN = 10;

/**
 * The messages whose pictures he will see for himself and not only read
 * about: the ones his answer is `about`, whoever posted them, and the
 * members' newest. His other own are never sent back to him. A link counts
 * as a picture, since nobody has opened it yet.
 */
export function messagesSeen(
  messages: Message[],
  botId: string,
  about: Iterable<string> = [],
): Set<string> {
  const seen = new Set<string>(about);
  let pictures = 0;
  for (const { id, author, attachments, content } of messages.toReversed()) {
    if (author?.id === botId) continue;
    pictures += [...(attachments?.values() ?? [])].filter((attachment) =>
      attachment.contentType?.startsWith("image/"),
    ).length;
    pictures += content?.match(/https?:\/\//g)?.length ?? 0;
    if (pictures > PICTURES_SEEN) break;
    seen.add(id);
  }
  return seen;
}

/**
 * The pictures looked up for a message, plus any image it has attached that
 * the lookup does not hold (it failed, or the message is only quoted).
 */
export function allPicturesOf(
  message: Message,
  lookedUp: { values(): Iterable<MessagePicture> } | undefined,
): (MessagePicture & { name?: string })[] {
  const pictures = new Map<string, MessagePicture & { name?: string }>(
    [...(lookedUp?.values() ?? [])].map((picture) => [picture.url, picture]),
  );
  for (const attachment of message.attachments?.values() ?? []) {
    if (!attachment.contentType?.startsWith("image/")) continue;
    const { url } = attachment;
    pictures.set(url, {
      url,
      ...pictures.get(url),
      name: attachment.name || undefined,
    });
  }
  return [...pictures.values()];
}

// One custom emoji token: <:monkaHmm:722280797025075271>, <a:party:…>
const CUSTOM_EMOJI = /<(a)?:(\w+):(\d+)>/;

export async function splitEmojiNameAndId(emoji: string) {
  const match = emoji.match(CUSTOM_EMOJI);
  if (match) {
    return {
      animated: !!match[1],
      name: match[2],
      id: match[3],
    };
  }
  return null;
}

export async function extractEmojisFromAllMessage(
  message: Message,
  localMongo: import("mongodb").MongoClient,
  options: CaptionOptions = {},
) {
  // Returns a Collection of emojis, each with its url and its caption when
  // it has one
  const messageEmojisCollection = new Collection<string, unknown>();
  // Emojis may touch each other or the words around them.
  const messageEmojis = ((message as Message).content ?? "").matchAll(
    new RegExp(CUSTOM_EMOJI, "g"),
  );
  // Map URL to original emoji string
  const emojiMapping = new Map<string, string>();
  for (const [emoji, , , emojiId] of messageEmojis) {
    emojiMapping.set(`https://cdn.discordapp.com/emojis/${emojiId}.png`, emoji);
  }

  if (emojiMapping.size > 0) {
    const emojiUrls = [...emojiMapping.keys()];
    // Caption all images at once
    const { imagesMap, failed } = await AIService.captionImages(
      emojiUrls,
      localMongo,
      "EMOJI",
      options,
    );
    const captioned = new Map(
      [...imagesMap.values()].map((emojiData) => [emojiData.url, emojiData]),
    );
    for (const [url, emoji] of emojiMapping) {
      if (failed?.has(url)) continue;
      messageEmojisCollection.set(emoji, captioned.get(url) ?? { url });
    }
  }

  return messageEmojisCollection;
}

/** Sticker on a message as a StickerPart (vision-captioned), or undefined. */
export async function collectStickerPart(
  message: Message,
  localMongo: import("mongodb").MongoClient,
  options: CaptionOptions = {},
): Promise<StickerPart | undefined> {
  if (message.stickers.size !== 1) return undefined;
  const sticker = message.stickers.first();
  if (!sticker) return undefined;
  const { images } = await AIService.captionImages(
    [sticker.url],
    localMongo,
    "STICKER",
    options,
  );
  return {
    name: sticker.name,
    description: sticker.description || undefined,
    caption: images[0] || undefined,
    // Handle for image tools — Discord sticker CDN URLs are plain http(s)
    ...(sticker.url?.startsWith("http") ? { url: sticker.url } : {}),
  };
}

/** Someone's picture: their avatar for this server, else their own. */
export function avatarUrlOf(user: User, member?: GuildMember | null) {
  if (!user.avatar && !member?.avatar) return null;
  return utilities.getDiscordAvatarUrl(
    user.id,
    user.avatar,
    512,
    member?.avatar
      ? { guildId: member.guild.id, avatarHash: member.avatar }
      : null,
  );
}

/**
 * The same picture as a still, for the image model: Discord serves an
 * animated avatar as a PNG too.
 */
export function stillAvatarUrlOf(user: User, member?: GuildMember | null) {
  return avatarUrlOf(user, member)?.replace(/\.gif(?=\?)/, ".png") ?? null;
}
