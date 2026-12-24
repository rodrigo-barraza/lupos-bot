// ============================================================
// HighlightCleanup — cards that show what they may not
// ============================================================
// Cards follow a deletion the bot hears of. This looks through the ones
// posted before, and through deletions it missed, by asking Discord about
// every message shown or quoted. Behind src/scripts/clean-old-highlights.ts.
// ============================================================

import type { Channel, Client, TextChannel } from "discord.js";
import {
  isAgeRestricted,
  isPublic,
} from "#root/services/discord/ChannelVisibility.ts";
import {
  redrawCard,
  removeCard,
} from "#root/services/discord/HighlightBoard.ts";
import {
  listHighlights,
  readArchivedPlaces,
} from "#root/services/discord/HighlightPosts.ts";
import type { StoredPost } from "#root/services/discord/HighlightPosts.ts";
import { isClosed, isGone } from "#root/services/discord/ReadErrors.ts";

/** What is wrong with a card. The first two take it out of #highlights. */
export type Fault =
  | "messageDeleted"
  | "messagePrivate"
  | "quoteDeleted"
  | "quotePrivate";

export interface CleanupCounts {
  cards: number;
  faults: Record<Fault, number>;
  /** Fine but for the age restriction of the channel: left as they are. */
  ageRestricted: number;
  /** Discord gave no answer about them, or did not take the change. */
  failed: number;
}

type Standing = "deleted" | "private" | "ageRestricted" | "fine";

/** What Discord says about a message, for everyone to see or not. */
async function readStanding(
  client: Client,
  channelId: string,
  messageId: string,
): Promise<Standing> {
  try {
    const channel = (await client.channels.fetch(channelId)) as Channel;
    if (!isPublic(channel)) return "private";
    await (channel as TextChannel).messages.fetch({
      message: messageId,
      force: true,
      cache: false,
    });
    return isAgeRestricted(channel) ? "ageRestricted" : "fine";
  } catch (error: unknown) {
    if (isGone(error)) return "deleted";
    if (isClosed(error)) return "private";
    throw error;
  }
}

async function examine(
  client: Client,
  post: StoredPost,
): Promise<Fault | "ageRestricted" | null> {
  const message = await readStanding(client, post.channelId, post.messageId);
  if (message === "deleted") return "messageDeleted";
  if (message === "private") return "messagePrivate";

  const { quotedMessageId, quotedChannelId } =
    post.quotedMessageId === undefined ? await readArchivedPlaces(post) : post;
  if (quotedMessageId && quotedChannelId) {
    const quote = await readStanding(client, quotedChannelId, quotedMessageId);
    if (quote === "deleted") return "quoteDeleted";
    if (quote === "private") return "quotePrivate";
  }
  return message === "ageRestricted" ? message : null;
}

async function mend(
  client: Client,
  post: StoredPost,
  fault: Fault,
): Promise<void> {
  const isMessage = fault === "messageDeleted" || fault === "messagePrivate";
  await (isMessage ? removeCard(client, post) : redrawCard(client, post));
}

/**
 * Counts what is wrong with the cards in #highlights and, where `apply`,
 * removes those whose own message is at fault and draws the others again
 * without the quote.
 */
export async function cleanHighlights(
  client: Client,
  { apply }: { apply: boolean },
): Promise<CleanupCounts> {
  const posts = await listHighlights();
  const counts: CleanupCounts = {
    cards: posts.length,
    faults: {
      messageDeleted: 0,
      messagePrivate: 0,
      quoteDeleted: 0,
      quotePrivate: 0,
    },
    ageRestricted: 0,
    failed: 0,
  };
  for (const post of posts) {
    try {
      const result = await examine(client, post);
      if (result === "ageRestricted") counts.ageRestricted++;
      else if (result) {
        if (apply) await mend(client, post, result);
        counts.faults[result]++;
      }
    } catch {
      // Counted, and the next run asks again.
      counts.failed++;
    }
  }
  return counts;
}
