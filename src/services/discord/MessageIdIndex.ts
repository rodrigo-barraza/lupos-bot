// ============================================================
// MessageIdIndex — one document per message, held by a unique index
// ============================================================
// Every archive write is an upsert on the message's id, from live events
// and history scans side by side: without the index two of them can each
// insert the same message.
//
// The live bot only looks: documents are removed by the repair alone, which
// the scrape modes run, and only once what they know stands in the one that
// stays.
// ============================================================

import type { Collection, Document, MongoClient, ObjectId } from "mongodb";
import { MONGO_DB_NAME } from "#root/constants.ts";
import { inMessageOrder } from "#root/services/discord/ArchiveWrites.ts";
import { errorMessage } from "#root/services/discord/errors.ts";
import { mergeMessageCopies } from "#root/services/discord/MessageCopies.ts";
import { isDuplicateKeyError } from "#root/utilities/MongoErrors.ts";

/** A copy that changes while it is merged is read again, this often. */
const MERGE_ATTEMPTS = 5;
/** Live writes can add a copy between the repair and the index. */
const REPAIR_ATTEMPTS = 3;

const REPAIR_COMMAND = "node src/boot.ts mode=delete:duplicates";

interface StoredTwice {
  /** The message's id. */
  _id: string;
  copies: ObjectId[];
}

const messagesIn = (mongo: MongoClient, collectionName: string) =>
  mongo.db(MONGO_DB_NAME).collection(collectionName);

const createIndex = (collection: Collection<Document>) =>
  collection.createIndex({ id: 1 }, { unique: true, background: true });

/** Nothing says which messages these are, so no repair can merge them. */
const countWithoutId = (collection: Collection<Document>) =>
  collection.countDocuments({ id: null });

function findStoredTwice(
  collection: Collection<Document>,
): Promise<StoredTwice[]> {
  return collection
    .aggregate<StoredTwice>(
      [
        // Documents without an id are not copies of one another.
        { $match: { id: { $type: "string" } } },
        {
          $group: {
            _id: "$id",
            count: { $sum: 1 },
            copies: { $push: "$_id" },
          },
        },
        { $match: { count: { $gt: 1 } } },
      ],
      { allowDiskUse: true },
    )
    .toArray();
}

/** Matches the document only while it is still what was read. */
const unchanged = (document: Document) => ({
  _id: document._id,
  $expr: { $eq: ["$$ROOT", { $literal: document }] },
});

/**
 * Write what all copies know into the newest one, then remove the others.
 * A copy another process changes meanwhile stands, and is merged again.
 * Returns how many copies were removed.
 */
async function mergeCopies(
  collection: Collection<Document>,
  { _id: messageId, copies: copyIds }: StoredTwice,
): Promise<number> {
  let removed = 0;
  for (let attempt = 1; attempt <= MERGE_ATTEMPTS; attempt++) {
    const copies = await collection
      .find({ _id: { $in: copyIds } })
      .sort({ _id: -1 })
      .toArray();
    if (copies.length < 2) return removed;
    const [kept, ...others] = copies;
    const written = await collection.replaceOne(
      unchanged(kept),
      mergeMessageCopies(copies),
    );
    if (written.matchedCount !== 1) continue;
    for (const other of others) {
      removed += (await collection.deleteOne(unchanged(other))).deletedCount;
    }
  }
  console.warn(
    `⚠️ [MessageIdIndex] Message ${messageId} keeps changing, its copies are left as they are`,
  );
  return removed;
}

async function mergeStoredTwice(
  collection: Collection<Document>,
): Promise<void> {
  const storedTwice = await findStoredTwice(collection);
  console.log(
    `[INDEX] ${storedTwice.length} message id(s) stored more than once, merging their copies...`,
  );
  let removed = 0;
  for (const entry of storedTwice) {
    removed += await inMessageOrder([entry._id], () =>
      mergeCopies(collection, entry),
    );
  }
  console.log(`[INDEX] ${removed} merged copies removed`);
}

/**
 * For the live bot: the unique index on a message's id. Where copies stand
 * in its way it says so and changes nothing. Returns whether it stands.
 */
export async function ensureUniqueMessageIds(
  mongo: MongoClient,
): Promise<boolean> {
  const collection = messagesIn(mongo, "Messages");
  try {
    await createIndex(collection);
    return true;
  } catch (error: unknown) {
    if (!isDuplicateKeyError(error)) throw error;
    const { length } = await findStoredTwice(collection);
    const withoutId = await countWithoutId(collection);
    console.error(
      `❌ [MessageIdIndex] No unique index on the message id: ${length} id(s) are stored more than once. "${REPAIR_COMMAND}" merges them and builds it, unless more than one document has no id (${withoutId} now). (${errorMessage(error)})`,
    );
    return false;
  }
}

/** For the scrape modes: the same index, copies in its way merged first. */
export async function repairUniqueMessageIds(
  mongo: MongoClient,
  collectionName: string = "Messages",
): Promise<void> {
  const collection = messagesIn(mongo, collectionName);
  for (let attempt = 1; ; attempt++) {
    try {
      await createIndex(collection);
      break;
    } catch (error: unknown) {
      if (!isDuplicateKeyError(error) || attempt > REPAIR_ATTEMPTS) throw error;
      await mergeStoredTwice(collection);
      const withoutId = await countWithoutId(collection);
      if (withoutId > 1) {
        throw new Error(
          `${withoutId} documents in "${collectionName}" have no message id: the unique index cannot be built while more than one has none`,
          { cause: error },
        );
      }
    }
  }
  console.log(`[INDEX] Ensured unique index on "${collectionName}.id"`);
}
