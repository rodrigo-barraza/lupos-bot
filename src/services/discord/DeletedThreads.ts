// ============================================================
// DeletedThreads — the threads that are gone, by id
// ============================================================
// The archive alone cannot tell an archived thread from a deleted one:
// both have left the cache and name a parent everyone can read. A mark on
// the messages is not enough either, for one still being saved when its
// thread goes is written after it. Statistics and highlights leave out
// every thread on this list.
// ============================================================

import { EXCLUDE_SOFT_DELETED } from "#root/constants/QueryFilters.ts";
import MongoService from "#root/services/MongoService.ts";

interface DeletedThread {
  _id: string;
  guildId: string;
  deletedAt: Date;
}

function collection() {
  const db = MongoService.getDb("local");
  return db.collection<DeletedThread>("DeletedThreads");
}

/** Lists the thread first, so that no late write escapes both. */
export async function recordDeletedThread(
  guildId: string,
  threadId: string,
): Promise<void> {
  const deletedAt = new Date();
  await collection().updateOne(
    { _id: threadId },
    { $set: { guildId, deletedAt } },
    { upsert: true },
  );
  await MongoService.getDb("local")
    .collection("Messages")
    .updateMany(
      { guildId, channelId: threadId, ...EXCLUDE_SOFT_DELETED },
      { $set: { isDeleted: true, deletedAt } },
    );
}

/**
 * What was saved in deleted threads after their messages were marked, or
 * while marking them failed. The server is named for its index: these ids
 * alone would have the whole archive read.
 */
export async function countUnmarkedMessages(): Promise<number> {
  const threads = await collection().find().toArray();
  return MongoService.getDb("local")
    .collection("Messages")
    .countDocuments({
      guildId: { $in: [...new Set(threads.map(({ guildId }) => guildId))] },
      channelId: { $in: threads.map(({ _id }) => _id) },
      ...EXCLUDE_SOFT_DELETED,
    });
}

export async function readDeletedThreadIds(guildId: string): Promise<string[]> {
  const threads = await collection().find({ guildId }).toArray();
  return threads.map(({ _id }) => _id);
}

export async function isDeletedThread(threadId: string): Promise<boolean> {
  return (await collection().findOne({ _id: threadId })) !== null;
}
