// ============================================================
// ArchiveWrites — the road every live archive write takes
// ============================================================
// Three promises the Messages collection rests on:
// 1. Order: saves and edits of one message run one after another, so an
//    edit is never overwritten by the slower save of what it replaced.
// 2. Deletes stick: a deletion is remembered, and any write that lands
//    after it (a save still copying media, a page read before the delete)
//    is marked deleted again.
// 3. Nothing is dropped on a stall: a write Mongo could not take is kept,
//    with everything behind it, and tried again until it lands.
// ============================================================

import { MongoError, MongoServerError } from "mongodb";
import type { MongoClient } from "mongodb";
import { EXCLUDE_SOFT_DELETED, MONGO_DB_NAME } from "#root/constants.ts";
import { errorMessage } from "#root/services/discord/errors.ts";
import BoundedMap from "#root/utilities/BoundedMap.ts";

const MESSAGES = "Messages";
const RETRY_DELAY_MS = 15_000;

/** Hours of a busy server's writes; past it the oldest are let go. */
export const MAX_KEPT_WRITES = 5_000;

interface KeptWrite {
  label: string;
  write: () => Promise<unknown>;
}

const lanes = new Map<string, Promise<unknown>>();
const kept: KeptWrite[] = [];
const recentlyDeleted = new BoundedMap<string, true>(10_000, 60 * 60 * 1000);
let stalledSinceMs: number | null = null;
let lostWrites = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let draining: Promise<void> | null = null;

/** Run `task` once every earlier task about the same message is over. */
export function inMessageOrder<T>(
  messageId: string,
  task: () => Promise<T>,
): Promise<T> {
  const earlier = lanes.get(messageId);
  const current = earlier ? earlier.then(task, task) : task();
  lanes.set(messageId, current);
  const leave = () => {
    if (lanes.get(messageId) === current) lanes.delete(messageId);
  };
  current.then(leave, leave);
  return current;
}

/**
 * Whether Mongo never took the write (unreachable, timed out, stepping
 * down), as opposed to having refused it: only the first is worth a retry.
 */
function isUnreachable(error: unknown): boolean {
  if (error instanceof MongoServerError) {
    return error.hasErrorLabel("RetryableWriteError");
  }
  return error instanceof MongoError;
}

function scheduleRetry(): void {
  if (retryTimer || kept.length === 0) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void retryKeptWrites();
  }, RETRY_DELAY_MS);
  retryTimer.unref?.();
}

function keep(entry: KeptWrite): void {
  stalledSinceMs ??= Date.now();
  kept.push(entry);
  if (kept.length > MAX_KEPT_WRITES) {
    kept.shift();
    lostWrites++;
  }
  scheduleRetry();
}

async function drain(): Promise<void> {
  while (kept.length > 0) {
    const entry = kept[0];
    try {
      await entry.write();
    } catch (error: unknown) {
      if (isUnreachable(error)) return;
      console.error(
        `❌ [ArchiveWrites] ${entry.label} refused by Mongo: ${errorMessage(error)}`,
      );
    }
    // The bound may have let this one go while it was being written.
    if (kept[0] === entry) kept.shift();
  }
  stalledSinceMs = null;
  console.log("🗄️ [ArchiveWrites] Every kept archive write has landed");
}

/** Try the kept writes now, in order, up to the first that still fails. */
export function retryKeptWrites(): Promise<void> {
  if (kept.length === 0) return Promise.resolve();
  draining ??= drain().finally(() => {
    draining = null;
    scheduleRetry();
  });
  return draining;
}

/**
 * Write now, or keep the write for later when Mongo is unreachable. While
 * any write is kept, new ones line up behind it. Returns whether the write
 * landed; a write Mongo refused throws.
 */
export async function writeOrKeep(
  label: string,
  write: () => Promise<unknown>,
): Promise<boolean> {
  if (kept.length === 0) {
    try {
      await write();
      return true;
    } catch (error: unknown) {
      if (!isUnreachable(error)) throw error;
      console.warn(
        `⚠️ [ArchiveWrites] ${label} not written (${errorMessage(error)}), keeping it to try again`,
      );
    }
  }
  keep({ label, write });
  return false;
}

async function setDeleted(
  mongo: MongoClient,
  messageIds: string[],
  collectionName: string,
): Promise<number> {
  const result = await mongo
    .db(MONGO_DB_NAME)
    .collection(collectionName)
    .updateMany(
      { id: { $in: messageIds }, ...EXCLUDE_SOFT_DELETED },
      { $set: { isDeleted: true, deletedAt: new Date() } },
    );
  return result.modifiedCount;
}

/**
 * Mark messages deleted by their ids alone, keeping every document for the
 * audit trail (live readers filter with EXCLUDE_SOFT_DELETED). Returns how
 * many documents were marked now.
 */
export async function markMessagesDeleted(
  mongo: MongoClient,
  messageIds: string[],
): Promise<number> {
  for (const id of messageIds) recentlyDeleted.set(id, true);
  let marked = 0;
  await writeOrKeep(`Deletion of ${messageIds.length} message(s)`, async () => {
    marked = await setDeleted(mongo, messageIds, MESSAGES);
  });
  return marked;
}

/** After writing these messages: mark again the ones deleted meanwhile. */
export async function remarkDeleted(
  mongo: MongoClient,
  messageIds: string[],
  collectionName: string = MESSAGES,
): Promise<void> {
  const deleted = messageIds.filter((id) => recentlyDeleted.has(id));
  if (deleted.length > 0) await setDeleted(mongo, deleted, collectionName);
}

/** When writes started to be kept, or null while they all land. */
export function archiveStalledSinceMs(): number | null {
  return stalledSinceMs;
}

export function keptWriteCount(): number {
  return kept.length;
}

/** How many writes the bound let go since this was last asked. */
export function takeLostWriteCount(): number {
  const lost = lostWrites;
  lostWrites = 0;
  return lost;
}

/** Wait for the writes under way, then try the kept ones once more. */
export async function settleArchiveWrites(): Promise<void> {
  await Promise.allSettled([...lanes.values()]);
  await retryKeptWrites();
}
