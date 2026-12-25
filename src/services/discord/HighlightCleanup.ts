// ============================================================
// HighlightCleanup — cards that show what they may not
// ============================================================
// Cards follow a deletion the bot hears of. This looks through the ones
// posted before, by the rule a new card is posted by, and asks Discord about
// every message shown or quoted. Behind src/scripts/clean-old-highlights.ts.
// ============================================================

import { ClientApplication, Routes } from "discord.js";
import type {
  APIApplication,
  APIUser,
  Client,
  ClientUser,
  Message,
  TextChannel,
} from "discord.js";
import {
  isAgeRestricted,
  isPublic,
  threadParentId,
} from "#root/services/discord/ChannelVisibility.ts";
import {
  isHighlightable,
  redrawCard,
  removeCard,
} from "#root/services/discord/HighlightBoard.ts";
import {
  listHighlights,
  placesOf,
  savePlaces,
} from "#root/services/discord/HighlightPosts.ts";
import type { StoredPost } from "#root/services/discord/HighlightPosts.ts";
import { isClosed, isGone } from "#root/services/discord/ReadErrors.ts";

/** Why a message may not be shown. */
export type Fault = "deleted" | "private" | "ageRestricted" | "notice";
export type FaultCounts = Record<Fault, number>;

export interface CleanupCounts {
  cards: number;
  /** Removed: their own message may not be shown. */
  removed: FaultCounts;
  /** Redrawn without the quote: the message quoted may not be shown. */
  redrawn: FaultCounts;
  /** Discord gave no answer about them, or did not take the change. */
  failed: number;
}

export interface MaintenanceOptions {
  /** Change the cards; otherwise they are only counted. */
  apply: boolean;
  /** Reads anew who may see which channel. */
  refresh: () => Promise<void>;
}

/**
 * Loads what a client that only sends requests lacks: the channels; itself,
 * without which it cannot read a message it reacted to; and its application,
 * without which it cannot read a reaction with a custom emoji. Hands back how
 * to load the channels again: no event tells it that one was closed.
 */
export async function loadWithoutGateway(
  client: Client,
  guildId: string,
): Promise<MaintenanceOptions["refresh"]> {
  const { id } = (await client.rest.get(Routes.user())) as APIUser;
  client.user = (await client.users.fetch(id)) as ClientUser;
  const application = await client.rest.get(Routes.currentApplication());
  // discord.js makes one only at the gateway's READY: its type is private.
  client.application = Reflect.construct(ClientApplication, [
    client,
    application as APIApplication,
  ]) as ClientApplication;
  const guild = await client.guilds.fetch(guildId);
  const refresh = async () => {
    await Promise.all([guild.channels.fetch(), guild.roles.fetch()]);
  };
  await refresh();
  return refresh;
}

/**
 * Settles the cards one by one, each by the permissions as they are at that
 * moment: hundreds take minutes. Resolves with how many could not be.
 */
export async function settleCards(
  posts: StoredPost[],
  refresh: MaintenanceOptions["refresh"],
  settle: (post: StoredPost) => Promise<void>,
): Promise<number> {
  let failed = 0;
  for (const post of posts) {
    try {
      await refresh();
      await settle(post);
    } catch {
      // Counted, and the next run asks again.
      failed++;
    }
  }
  return failed;
}

/** The message, when it may stand in #highlights, or why it may not. */
async function examine(
  client: Client,
  channelId: string,
  messageId: string,
): Promise<Message | Fault> {
  try {
    const channel = (await client.channels.fetch(channelId)) as TextChannel;
    const message = await channel.messages.fetch({
      message: messageId,
      force: true,
      cache: false,
    });
    if (await isHighlightable(message)) return message;
    if (!isPublic(channel)) return "private";
    return isAgeRestricted(channel) ? "ageRestricted" : "notice";
  } catch (error: unknown) {
    if (isGone(error)) return "deleted";
    if (isClosed(error)) return "private";
    throw error;
  }
}

async function cleanCard(
  client: Client,
  post: StoredPost,
  apply: boolean,
  { removed, redrawn }: CleanupCounts,
): Promise<void> {
  const message = await examine(client, post.channelId, post.messageId);
  if (typeof message === "string") {
    if (apply) await removeCard(client, post);
    removed[message]++;
    return;
  }

  // A card that says it quotes nothing was drawn without the quote.
  const isUnknown = post.quotedMessageId === undefined;
  const parentId = threadParentId(message.channel);
  const places = placesOf(post.channelId, parentId, message.reference);
  const { quotedMessageId, quotedChannelId } = isUnknown ? places : post;
  if (quotedMessageId && quotedChannelId) {
    const quote = await examine(client, quotedChannelId, quotedMessageId);
    if (typeof quote === "string") {
      if (apply) await redrawCard(client, post);
      redrawn[quote]++;
      return;
    }
  }
  if (apply && isUnknown) await savePlaces(post.messageId, places);
}

/**
 * Counts what is wrong with the cards in #highlights and, where `apply`,
 * mends it: a card whose own message may not be shown is removed, any other
 * is drawn again without its quote.
 */
export async function cleanHighlights(
  client: Client,
  { apply, refresh }: MaintenanceOptions,
): Promise<CleanupCounts> {
  const none = { deleted: 0, private: 0, ageRestricted: 0, notice: 0 };
  const posts = await listHighlights();
  const counts: CleanupCounts = {
    cards: posts.length,
    removed: { ...none },
    redrawn: { ...none },
    failed: 0,
  };
  counts.failed = await settleCards(posts, refresh, (post) =>
    cleanCard(client, post, apply, counts),
  );
  return counts;
}
