// ============================================================
// ReplyChainImages — the pictures further up a reply chain
// ============================================================
// Remix chains: "lupos, put that cat on the throne with us bowing",
// replying to a reply to the cat. The replied-to message's own image is
// THE IMAGE BEING DISCUSSED (PromptBuilder); the links above it are the
// rest of the gag — each one's first picture rides as a reference too,
// so generate_image can combine them and members can keep building.
// Up to REPLY_CHAIN_DEPTH links, oldest last, each resolved from the
// turn's history, then the channel cache, before a fetch.
// ============================================================

import type { Message } from "discord.js";

import {
  allPicturesOf,
  canBeShown,
  type MessagePicture,
  type PicturesByMessage,
} from "#root/services/discord/MessagePictures.ts";

/** How many links before the quoted parent a reply chain is followed. */
export const REPLY_CHAIN_DEPTH = 4;

export interface ChainImage extends MessagePicture {
  label: string;
  /** The message that carried the picture, so its rules can be found. */
  messageId: string;
}

/**
 * A message's first still picture that can be shown, with what the turn's
 * lookup found of it: one it carries, else an embed's.
 */
function firstShownPictureOf(
  message: Message,
  pictures?: PicturesByMessage,
): MessagePicture | null {
  const { url, caption, outcome } =
    allPicturesOf(message, pictures?.get(message.id)).find(canBeShown) ?? {};
  if (url) return { url, caption, outcome };
  const still = embeddedStillOf(message);
  return still ? { url: still } : null;
}

/** The link of a message's first still picture. */
export function firstPictureOf(message: Message): string | null {
  return firstShownPictureOf(message)?.url ?? null;
}

/** Whether there is a picture in it, even one that can't be shown. */
export function hasPicture(message: Message): boolean {
  return (
    !!message.attachments?.some((a) =>
      (a.contentType ?? "").startsWith("image/"),
    ) ||
    (message.stickers?.size ?? 0) > 0 ||
    !!firstPictureOf(message)
  );
}

function embeddedStillOf(message: Message): string | null {
  for (const embed of message.embeds ?? []) {
    const url =
      embed.image?.proxyURL ||
      embed.image?.url ||
      embed.thumbnail?.proxyURL ||
      embed.thumbnail?.url;
    if (url) return url;
  }
  return null;
}

/** Messages the turn already holds (its fetched history), by id. */
export type KnownMessages = { get(id: string): Message | undefined };

async function parentOf(
  message: Message,
  known: KnownMessages | undefined,
): Promise<Message | null> {
  const parentId = message.reference?.messageId;
  if (!parentId) return null;
  const held = known?.get(parentId);
  if (held) return held;
  const messages = message.channel?.messages;
  if (!messages) return null;
  const cached = messages.cache?.get(parentId);
  if (cached) return cached;
  try {
    return await messages.fetch(parentId);
  } catch {
    return null;
  }
}

/**
 * The ids of a message and of the links above it in its reply chain, as
 * far up as `known` holds them.
 */
export function chainIdsOf(
  message: Message,
  known: (id: string) => Message | undefined,
  depth = Infinity,
): Set<string> {
  const ids = new Set([message.id]);
  let link: Message | undefined = message;
  while (link && ids.size <= depth) {
    const parentId: string | undefined = link.reference?.messageId;
    link = parentId && !ids.has(parentId) ? known(parentId) : undefined;
    if (link) ids.add(link.id);
  }
  return ids;
}

/**
 * The pictures above `replied` in its chain (not its own), nearest
 * first. `botId` names Lupos's own drawings as his; `pictures` are the ones
 * the turn has looked up.
 */
export async function earlierChainImages(
  replied: Message | null | undefined,
  botId: string,
  known?: KnownMessages,
  pictures?: PicturesByMessage,
): Promise<ChainImage[]> {
  const images: ChainImage[] = [];
  const seen = new Set<string>();
  let link = replied ?? null;
  for (let step = 1; link && step <= REPLY_CHAIN_DEPTH; step++) {
    link = await parentOf(link, known);
    if (!link || seen.has(link.id)) break;
    seen.add(link.id);
    const picture = firstShownPictureOf(link, pictures);
    if (!picture) continue;
    const whose =
      link.author?.id === botId
        ? "your own earlier drawing"
        : `posted by ${link.member?.displayName ?? link.author?.username ?? "someone"}`;
    images.push({
      ...picture,
      messageId: link.id,
      label: `EARLIER IN THE REPLY CHAIN (${step} ${step === 1 ? "link" : "links"} above the replied-to message, ${whose})`,
    });
  }
  return images;
}
