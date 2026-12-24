// ============================================================
// MessageIdIndex — one document per message, held by a unique index
// ============================================================
// Every archive write is an upsert on the message's id, from live events
// and history scans side by side: without the index two of them can each
// insert the same message.
// ============================================================

import type { MongoClient } from "mongodb";
import { MONGO_DB_NAME } from "#root/constants.ts";

export async function deleteDuplicateMessagesByID(
  mongo: MongoClient,
  collectionName: string = "Messages",
) {
  const db = mongo.db(MONGO_DB_NAME);
  const collection = db.collection(collectionName);

  console.log("[START] Finding and deleting duplicate messages...");

  // Find all duplicate IDs using aggregation
  const duplicates = await collection
    .aggregate([
      {
        $group: {
          _id: "$id",
          count: { $sum: 1 },
          docs: { $push: "$_id" },
        },
      },
      {
        $match: {
          count: { $gt: 1 },
        },
      },
    ])
    .toArray();

  console.log(`[INFO] Found ${duplicates.length} message IDs with duplicates`);

  let totalDeleted = 0;

  for (const duplicate of duplicates) {
    // Keep the first document, delete the rest
    const docsToDelete = duplicate.docs.slice(1);

    if (docsToDelete.length > 0) {
      const result = await collection.deleteMany({
        _id: { $in: docsToDelete },
      });
      totalDeleted += result.deletedCount;
      console.log(
        `[DELETE] Deleted ${result.deletedCount} duplicate(s) for message ID: ${duplicate._id}`,
      );
    }
  }

  console.log(`[COMPLETE] Total duplicates deleted: ${totalDeleted}`);

  return {
    duplicateIdsFound: duplicates.length,
    totalDeleted: totalDeleted,
  };
}

/**
 * The unique index on a message's id, which every upsert goes through.
 * Duplicates left by earlier runs are removed first when they stand in
 * its way.
 */
export async function ensureUniqueMessageIds(
  mongo: MongoClient,
  collectionName: string = "Messages",
): Promise<void> {
  const collection = mongo.db(MONGO_DB_NAME).collection(collectionName);
  const createIndex = () =>
    collection.createIndex({ id: 1 }, { unique: true, background: true });
  try {
    await createIndex();
  } catch (error: unknown) {
    if ((error as { code?: number } | null)?.code !== 11000) throw error;
    console.log(
      `[INDEX] Duplicate keys found — deduplicating before indexing...`,
    );
    await deleteDuplicateMessagesByID(mongo, collectionName);
    await createIndex();
  }
  console.log(`[INDEX] Ensured unique index on "${collectionName}.id"`);
}
