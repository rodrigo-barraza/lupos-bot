// ============================================================
// HighlightRefill — cards posted while Discord withheld messages
// ============================================================
// Without the Message Content intent a message reaches the bot empty, and
// so did its card. The originals can be read now: this finds such cards and
// draws them again. Behind src/scripts/refill-highlights.ts.
// ============================================================

import type { Client, Message } from "discord.js";
import {
  highlightsChannel,
  isHighlightable,
  readSource,
  redrawCard,
} from "#root/services/discord/HighlightBoard.ts";
import { listHighlights } from "#root/services/discord/HighlightPosts.ts";
import type { StoredPost } from "#root/services/discord/HighlightPosts.ts";
import { isGone } from "#root/services/discord/ReadErrors.ts";

export interface RefillCounts {
  cards: number;
  /** Cards that show nothing of their message. */
  blank: number;
  /** Of those, the ones whose message has something to show. */
  refilled: number;
  /** Discord gave no answer about them, or did not take the change. */
  failed: number;
}

/** A card with neither text nor picture, nor a word on what is attached. */
function isBlank({ embeds: [embed] }: Message): boolean {
  if (!embed) return false;
  const { description, image, fields } = embed;
  return (
    !description && !image && !fields.some(({ name }) => name === "Attachments")
  );
}

async function refillCard(
  client: Client,
  post: StoredPost,
  apply: boolean,
  counts: RefillCounts,
): Promise<void> {
  let card: Message;
  try {
    card = await highlightsChannel(client).messages.fetch({
      message: post.highlightMessageId,
      force: true,
      cache: false,
    });
  } catch (error: unknown) {
    // A moderator took it out of the channel.
    if (isGone(error)) return;
    throw error;
  }
  if (!isBlank(card)) return;
  counts.blank++;
  const source = await readSource(client, post);
  // What may not be shown any more is HighlightCleanup's to remove.
  if (!source || !(await isHighlightable(source))) return;
  const { content, attachments, stickers, messageSnapshots } = source;
  const size = attachments.size + stickers.size + messageSnapshots.size;
  if (!content && size === 0) return;
  if (apply) await redrawCard(client, post);
  counts.refilled++;
}

/** Counts the blank cards and, where `apply`, draws them again. */
export async function refillHighlights(
  client: Client,
  { apply }: { apply: boolean },
): Promise<RefillCounts> {
  const posts = await listHighlights();
  const counts = { cards: posts.length, blank: 0, refilled: 0, failed: 0 };
  for (const post of posts) {
    // Counted, and the next run asks again.
    await refillCard(client, post, apply, counts).catch(() => counts.failed++);
  }
  return counts;
}
