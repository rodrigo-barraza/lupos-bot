// ============================================================
// HighlightPosts — which card in #highlights shows which message
// ============================================================
// Mongo holds the list, so that a late reaction after a restart edits the
// card instead of posting a second one, and a deletion finds every card it
// concerns. Its errors are thrown: a card taken for missing would be posted
// twice.
// ============================================================

import { Constants, MessageReferenceType } from "discord.js";
import type { MessageReference } from "discord.js";
import type { Collection } from "mongodb";
import MongoService from "#root/services/MongoService.ts";

/** Where the quoted message stands; all null when a card quotes nothing. */
export interface QuotePlace {
  quotedMessageId: string | null;
  quotedChannelId: string | null;
  quotedParentChannelId: string | null;
}

export interface HighlightPost extends QuotePlace {
  /** The highlighted message, and the card about it. */
  messageId: string;
  highlightMessageId: string;
  guildId: string;
  channelId: string;
  /** The channel a thread hangs under; null when the message is in none. */
  parentChannelId: string | null;
  /** It shows something deleted, and waits to be drawn again or removed. */
  outdated?: boolean;
}

/** Cards older than this memory of places have none of it. */
export type StoredPost = Omit<
  HighlightPost,
  keyof QuotePlace | "parentChannelId"
> &
  Partial<HighlightPost>;

/**
 * Where a card holds the id a deletion names. A thread and the message it
 * began with share one, so the two kinds are never mixed.
 */
const FIELDS = {
  message: ["messageId", "quotedMessageId"],
  channel: [
    "channelId",
    "parentChannelId",
    "quotedChannelId",
    "quotedParentChannelId",
  ],
} as const;
export type DeletedKind = keyof typeof FIELDS;

/** Cards Mongo did not take: without these they would be posted again. */
const unsaved = new Map<string, HighlightPost>();

function collection(): Collection<StoredPost> {
  const db = MongoService.getDb("local");
  return db.collection<StoredPost>("HighlightPosts");
}

/** Every reaction and every deletion on the server asks by these two. */
export async function ensureHighlightIndexes(): Promise<void> {
  await collection().createIndex({ messageId: 1 });
  await collection().createIndex({ quotedMessageId: 1 });
}

export async function findHighlight(
  messageId: string,
): Promise<StoredPost | null> {
  return unsaved.get(messageId) ?? collection().findOne({ messageId });
}

export async function saveHighlight(post: HighlightPost): Promise<void> {
  try {
    await collection().updateOne(
      { messageId: post.messageId },
      {
        $set: post,
        $unset: { outdated: "" },
        $setOnInsert: { createdAt: new Date() },
      },
      { upsert: true },
    );
    unsaved.delete(post.messageId);
  } catch (error: unknown) {
    unsaved.set(post.messageId, post);
    console.warn(
      `[HighlightPosts] Save failed for ${post.messageId}: ${(error as Error).message}`,
    );
  }
}

export async function forgetHighlight(messageId: string): Promise<void> {
  unsaved.delete(messageId);
  await collection().deleteOne({ messageId });
}

export async function listHighlights(): Promise<StoredPost[]> {
  return collection().find().toArray();
}

/** The channels and threads that cards of this server show or quote. */
export async function listShownChannels(guildId: string): Promise<string[]> {
  const shown = await Promise.all(
    ["channelId", "quotedChannelId"].map((field) =>
      collection().distinct(field, { guildId }),
    ),
  );
  return [...new Set<string>(shown.flat().filter(Boolean))];
}

// ─── What was deleted ───────────────────────────────────────────

/**
 * Marks the cards that show or quote any of these messages, or anything
 * from these channels and the threads under them. The mark outlasts a
 * restart. Returns whether there are any.
 */
export async function markOutdated(
  kind: DeletedKind,
  ids: string[],
): Promise<boolean> {
  const fields = FIELDS[kind];
  const { matchedCount } = await collection().updateMany(
    { $or: fields.map((field) => ({ [field]: { $in: ids } })) },
    { $set: { outdated: true } },
  );
  const kept = [...unsaved.values()].filter((post) =>
    fields.some((field) => ids.includes(post[field] ?? "")),
  );
  for (const post of kept) post.outdated = true;
  return matchedCount + kept.length > 0;
}

export async function findOutdated(): Promise<StoredPost[]> {
  const stored = await collection().find({ outdated: true }).toArray();
  return [...stored, ...[...unsaved.values()].filter((post) => post.outdated)];
}

// ─── Cards older than this memory of places ─────────────────────

export type Places = QuotePlace & Pick<HighlightPost, "parentChannelId">;

/** What a card remembers about a message that stands here and refers there. */
export function placesOf(
  channelId: string,
  parentChannelId: string | null,
  reference: Partial<MessageReference> | null | undefined,
): Places {
  // A forward holds its own copy of what it shows.
  const isReply =
    reference?.messageId && reference.type !== MessageReferenceType.Forward;
  const quotedChannelId = (isReply && reference.channelId) || null;
  return {
    parentChannelId,
    quotedMessageId: isReply ? reference.messageId! : null,
    quotedChannelId,
    quotedParentChannelId:
      quotedChannelId === channelId ? parentChannelId : null,
  };
}

/** Where the archive says it all stands; null when it lacks the message. */
async function readArchivedPlaces({
  messageId,
  channelId,
}: StoredPost): Promise<Places | null> {
  const message = await MongoService.getDb("local")
    .collection("Messages")
    .findOne(
      { id: messageId },
      { projection: { _id: 0, channel: 1, reference: 1 } },
    );
  if (!message) return null;
  const { channel, reference } = message;
  // Any other channel's parent is its category.
  const isThread = Constants.ThreadChannelTypes.includes(channel?.type);
  return placesOf(channelId, isThread ? channel.parentId : null, reference);
}

const UNKNOWN_PLACES = { quotedMessageId: { $exists: false } };

/** Fills in what a card lacks; one that has it knows better. */
export async function savePlaces(
  messageId: string,
  places: Places,
): Promise<void> {
  await collection().updateOne(
    { messageId, ...UNKNOWN_PLACES },
    { $set: places },
  );
}

/**
 * Fills the places in where a card has none, so that deletions find old
 * cards, too. What the archive lacks stays unknown, for that is not the same
 * as quoting nothing: HighlightCleanup asks Discord.
 */
export async function rememberArchivedPlaces(): Promise<void> {
  const posts = await collection().find(UNKNOWN_PLACES).toArray();
  let found = 0;
  for (const post of posts) {
    const places = await readArchivedPlaces(post);
    if (!places) continue;
    await savePlaces(post.messageId, places);
    found++;
  }
  if (posts.length === 0) return;
  console.log(
    `[HighlightPosts] The archive tells what ${found} of ${posts.length} older card(s) quote`,
  );
}
