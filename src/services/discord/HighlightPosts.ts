// ============================================================
// HighlightPosts — which card in #highlights shows which message
// ============================================================
// Mongo holds the list, so that a late reaction after a restart edits the
// card instead of posting a second one, and a deletion finds every card it
// concerns. Its errors are thrown: a card taken for missing would be posted
// twice.
// ============================================================

import type { Collection } from "mongodb";
import MongoService from "#root/services/MongoService.ts";

export interface HighlightPost {
  /** The highlighted message, and the card about it. */
  messageId: string;
  highlightMessageId: string;
  guildId: string;
  channelId: string;
  /** The message the card quotes, and where that stands. */
  quotedMessageId: string | null;
  quotedChannelId: string | null;
}

/** What a deletion names, and where a card holds its id. */
const FIELDS = {
  message: { shown: "messageId", quoted: "quotedMessageId" },
  channel: { shown: "channelId", quoted: "quotedChannelId" },
} as const;
export type DeletedKind = keyof typeof FIELDS;

/** Cards Mongo did not take: without these they would be posted again. */
const unsaved = new Map<string, HighlightPost>();

function collection(): Collection<HighlightPost> {
  const db = MongoService.getDb("local");
  return db.collection<HighlightPost>("HighlightPosts");
}

/** Every reaction and every deletion on the server asks by these two. */
export async function ensureHighlightIndexes(): Promise<void> {
  await collection().createIndex({ messageId: 1 });
  await collection().createIndex({ quotedMessageId: 1 });
}

export async function findHighlight(
  messageId: string,
): Promise<HighlightPost | null> {
  return unsaved.get(messageId) ?? collection().findOne({ messageId });
}

/** The cards that show, or quote, any of these messages or channels. */
export async function findHighlightsAbout(
  kind: DeletedKind,
  how: "shown" | "quoted",
  ids: string[],
): Promise<HighlightPost[]> {
  const field = FIELDS[kind][how];
  const stored = await collection()
    .find({ [field]: { $in: ids } })
    .toArray();
  const kept = [...unsaved.values()].filter((post) =>
    ids.includes(post[field] ?? ""),
  );
  return [...stored, ...kept];
}

export async function saveHighlight(post: HighlightPost): Promise<void> {
  try {
    await collection().updateOne(
      { messageId: post.messageId },
      { $set: post, $setOnInsert: { createdAt: new Date() } },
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
