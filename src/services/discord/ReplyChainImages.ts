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

import { REPLY_CHAIN_DEPTH } from "#root/services/discord/ConversationExtractor.ts";

export interface ChainImage {
  url: string;
  label: string;
  /** The message that carried the picture, so its rules can be found. */
  messageId: string;
}

/** A message's first still picture: an image attachment, else an embed's. */
export function firstPictureOf(message: Message): string | null {
  const attachment = message.attachments?.find((candidate) =>
    Boolean(candidate.contentType?.startsWith("image/")),
  );
  if (attachment) return attachment.proxyURL || attachment.url;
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
 * The pictures above `replied` in its chain (not its own), nearest
 * first. `botId` names Lupos's own drawings as his.
 */
export async function earlierChainImages(
  replied: Message | null | undefined,
  botId: string,
  known?: KnownMessages,
  depth = REPLY_CHAIN_DEPTH,
): Promise<ChainImage[]> {
  const images: ChainImage[] = [];
  const seen = new Set<string>();
  let link = replied ?? null;
  for (let step = 1; link && step <= depth; step++) {
    link = await parentOf(link, known);
    if (!link || seen.has(link.id)) break;
    seen.add(link.id);
    const url = firstPictureOf(link);
    if (!url) continue;
    const whose =
      link.author?.id === botId
        ? "your own earlier drawing"
        : `posted by ${link.member?.displayName ?? link.author?.username ?? "someone"}`;
    images.push({
      url,
      messageId: link.id,
      label: `EARLIER IN THE REPLY CHAIN (${step} ${step === 1 ? "link" : "links"} above the replied-to message, ${whose})`,
    });
  }
  return images;
}
