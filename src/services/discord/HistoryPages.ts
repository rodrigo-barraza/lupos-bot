// ============================================================
// HistoryPages — write what a history scan read into the archive
// ============================================================
// A page may be minutes old by the time its media is copied, and live
// events go on meanwhile. It therefore gives way to what they wrote, waits
// its turn with them message by message, and says exactly what of it did
// not reach the archive.
// ============================================================

import type { Message } from "discord.js";
import type { AnyBulkWriteOperation, Document, MongoClient } from "mongodb";
import { MONGO_DB_NAME } from "#root/constants.ts";
import {
  archiveDocument,
  archiveUpdate,
} from "#root/services/discord/ArchiveDocument.ts";
import {
  inMessageOrder,
  remarkDeleted,
} from "#root/services/discord/ArchiveWrites.ts";
import type { LiveWrites } from "#root/services/discord/ArchiveWrites.ts";
import { errorMessage } from "#root/services/discord/errors.ts";

const DUPLICATE_KEY_ERROR = 11000;

/** What became of the messages of a page. */
export interface PageResult {
  saved: number;
  duplicates: number;
  /** Messages that did not reach the archive... */
  errors: number;
  /** ...of which another try could save these. The others fail each time. */
  retryable: number;
}

interface PageTarget {
  mongo: MongoClient;
  collectionName: string;
  /** Write every field again, and count what changed as saved. */
  forceUpdate: boolean;
  liveWrites: LiveWrites;
}

interface PageEntry {
  message: Message;
  document: Record<string, unknown>;
}

interface BulkWriteFailure {
  writeErrors?: { code?: number; index: number }[];
  upsertedCount?: number;
}

/** The documents of a page; a message that cannot become one is logged. */
async function pageEntries(messages: Message[]): Promise<PageEntry[]> {
  const entries: PageEntry[] = [];
  for (const message of messages) {
    try {
      entries.push({ message, document: await archiveDocument(message) });
    } catch (error: unknown) {
      console.error(
        `  [ERROR] Message ${message.id} cannot be archived: ${errorMessage(error)}`,
      );
    }
  }
  return entries;
}

/**
 * What of the page is still the newest word: a message written live since
 * the scan began is left out, and reactions written live replace its own.
 */
function stillCurrent(entries: PageEntry[], live: LiveWrites): PageEntry[] {
  return entries
    .filter(({ message }) => !live.saved.has(message.id))
    .map(({ message, document }) => {
      const reactions = live.reactions.get(message.id);
      return {
        message,
        document: reactions ? { ...document, reactions } : document,
      };
    });
}

/**
 * Count a failed bulk write. The refusal of one document is final, unless
 * another writer inserted it first; anything else may pass another time.
 */
function countFailure(error: unknown, entries: PageEntry[]): PageResult {
  const { writeErrors = [], upsertedCount = 0 } = error as BulkWriteFailure;
  if (writeErrors.length === 0) {
    console.error(`  [ERROR] Bulk save failed: ${errorMessage(error)}`);
    const errors = entries.length - upsertedCount;
    return { saved: upsertedCount, duplicates: 0, errors, retryable: errors };
  }
  for (const { index, code } of writeErrors) {
    console.error(
      `  [ERROR] Message ${entries[index]?.message.id} refused by Mongo with code ${code}`,
    );
  }
  return {
    saved: upsertedCount,
    duplicates: 0,
    errors: writeErrors.length,
    retryable: writeErrors.filter(({ code }) => code === DUPLICATE_KEY_ERROR)
      .length,
  };
}

async function writeEntries(
  entries: PageEntry[],
  { mongo, collectionName, forceUpdate }: PageTarget,
): Promise<PageResult> {
  const operations: AnyBulkWriteOperation<Document>[] = entries.map(
    ({ message, document }) => ({
      updateOne: {
        filter: { id: document.id },
        update: archiveUpdate(message, document, { replaceAll: forceUpdate }),
        upsert: true,
      },
    }),
  );
  try {
    const result = await mongo
      .db(MONGO_DB_NAME)
      .collection(collectionName)
      .bulkWrite(operations, { ordered: false });
    // With forceUpdate, modifiedCount is the matched part that changed.
    const updated = forceUpdate ? result.modifiedCount || 0 : 0;
    return {
      saved: result.upsertedCount + updated,
      duplicates: (result.matchedCount || 0) - updated,
      errors: 0,
      retryable: 0,
    };
  } catch (error: unknown) {
    return countFailure(error, entries);
  }
}

/** Archive a page of history. A failure is counted, never thrown. */
export async function saveHistoryPage(
  messages: Message[],
  target: PageTarget,
): Promise<PageResult> {
  const entries = await pageEntries(messages);
  const messageIds = entries.map(({ message }) => message.id);
  const result = await inMessageOrder(messageIds, async () => {
    const current = stillCurrent(entries, target.liveWrites);
    if (current.length === 0) {
      return { saved: 0, duplicates: 0, errors: 0, retryable: 0 };
    }
    const written = await writeEntries(current, target);
    // Also after a failure: the rest of the page may have landed.
    try {
      await remarkDeleted(target.mongo, messageIds);
    } catch (error: unknown) {
      console.error(
        `  [ERROR] Deleted messages of a page not marked: ${errorMessage(error)}`,
      );
    }
    return written;
  });
  return {
    ...result,
    errors: result.errors + messages.length - entries.length,
  };
}
