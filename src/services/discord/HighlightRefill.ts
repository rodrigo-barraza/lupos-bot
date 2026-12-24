// ============================================================
// HighlightRefill — cards posted while Discord withheld messages
// ============================================================
// Without the Message Content intent a message reaches the bot empty, and
// so did its card. The originals can be read now: this finds such cards and
// draws them again. Behind src/scripts/refill-highlights.ts.
// ============================================================

import type { Client, Message } from "discord.js";
import {
  draw,
  highlightsChannel,
  isHighlightable,
  readSource,
} from "#root/services/discord/HighlightBoard.ts";
import { showsSomething } from "#root/services/discord/HighlightCard.ts";
import { settleCards } from "#root/services/discord/HighlightCleanup.ts";
import type { MaintenanceOptions } from "#root/services/discord/HighlightCleanup.ts";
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
  if (!showsSomething(source)) return;
  // Never `redrawCard`, which takes away a card whose message is gone.
  const isRefilled =
    !apply ||
    (await draw(client, source, { existing: post, isContender: false }));
  if (isRefilled) counts.refilled++;
}

/** Counts the blank cards and, where `apply`, draws them again. */
export async function refillHighlights(
  client: Client,
  { apply, refresh }: MaintenanceOptions,
): Promise<RefillCounts> {
  const posts = await listHighlights();
  const counts = { cards: posts.length, blank: 0, refilled: 0, failed: 0 };
  counts.failed = await settleCards(posts, refresh, (post) =>
    refillCard(client, post, apply, counts),
  );
  return counts;
}
