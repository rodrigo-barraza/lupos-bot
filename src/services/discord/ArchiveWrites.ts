// ============================================================
// ArchiveWrites — the road every archive write takes
// ============================================================
// Three promises the Messages collection rests on:
// 1. Order: writes about one message run one after another, live ones and
//    pages of history alike, so an edit is never overwritten by the slower
//    save of what it replaced.
// 2. Deletes stick: a deletion is remembered, and any write that lands
//    after it (a save still copying media, a page read before the delete)
//    is marked deleted again.
// 3. Nothing is dropped on a stall: a write Mongo could not take is kept,
//    with everything behind it, and tried again until it lands. Deletions
//    are kept apart, without a bound and even when Mongo refused them: a
//    lost save can be read again from Discord, a lost deletion cannot.
// ============================================================

import { MongoError, MongoServerError } from "mongodb";
import type { MongoClient } from "mongodb";
import { EXCLUDE_SOFT_DELETED, MONGO_DB_NAME } from "#root/constants.ts";
import { errorMessage } from "#root/services/discord/errors.ts";

const RETRY_DELAY_MS = 15_000;

/** Hours of a busy server's writes; past it the oldest are let go. */
export const MAX_KEPT_WRITES = 5_000;

/** Longer than any page of history takes from its fetch to its write. */
export const DELETION_MEMORY_MS = 24 * 60 * 60_000;

const DELETION_BATCH = 1_000;

interface KeptWrite {
  label: string;
  write: () => Promise<unknown>;
}

interface RunningWrite {
  sinceMs: number;
  work: Promise<unknown>;
}

/** What live events wrote about messages while a history scan ran. */
export interface LiveWrites {
  /** Messages written whole. */
  saved: Set<string>;
  /** Messages of which only the reactions were written, and those. */
  reactions: Map<string, unknown[]>;
}

const lanes = new Map<string, Promise<unknown>>();
const running = new Set<RunningWrite>();
const scans = new Set<LiveWrites>();
const kept: KeptWrite[] = [];
/** Message id → when its deletion was heard. */
const deletions = new Map<string, number>();
const pendingDeletions = new Set<string>();
/** Taken from the pending ones while a retry writes them. */
let deletionsBeingRetried = 0;
/** Where the pending deletions go: the process has one archive. */
let deletionsMongo: MongoClient | null = null;
let stalledSinceMs: number | null = null;
let lostWrites = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let draining: Promise<void> | null = null;

function track<T>(work: Promise<T>): Promise<T> {
  const entry = { sinceMs: Date.now(), work };
  running.add(entry);
  const end = () => running.delete(entry);
  work.then(end, end);
  return work;
}

/**
 * Run `task` once every earlier task about any of these messages is over;
 * later ones about them wait for it.
 */
export function inMessageOrder<T>(
  messageIds: string[],
  task: () => Promise<T>,
): Promise<T> {
  const earlier = messageIds.flatMap((id) => lanes.get(id) ?? []);
  const current = track(
    earlier.length > 0 ? Promise.allSettled(earlier).then(task) : task(),
  );
  for (const id of messageIds) lanes.set(id, current);
  const leave = () => {
    for (const id of messageIds) {
      if (lanes.get(id) === current) lanes.delete(id);
    }
  };
  current.then(leave, leave);
  return current;
}

/**
 * Run a scan of history, told of every live write that lands meanwhile:
 * what it read of those messages may be older than what the archive holds.
 */
export async function besideLiveWrites<T>(
  scan: (liveWrites: LiveWrites) => Promise<T>,
): Promise<T> {
  const liveWrites: LiveWrites = { saved: new Set(), reactions: new Map() };
  scans.add(liveWrites);
  try {
    return await scan(liveWrites);
  } finally {
    scans.delete(liveWrites);
  }
}

export function noteLiveSave(messageId: string): void {
  for (const { saved } of scans) saved.add(messageId);
}

export function noteLiveReactions(messageId: string, live: unknown[]): void {
  for (const { reactions } of scans) reactions.set(messageId, live);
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
  if (retryTimer || keptWriteCount() === 0) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void retryKeptWrites();
  }, RETRY_DELAY_MS);
  retryTimer.unref?.();
}

function stall(): void {
  stalledSinceMs ??= Date.now();
  scheduleRetry();
}

function keep(entry: KeptWrite): void {
  kept.push(entry);
  if (kept.length > MAX_KEPT_WRITES) {
    kept.shift();
    lostWrites++;
  }
  stall();
}

/** Returns false when Mongo still cannot be reached. */
async function attemptKept({ label, write }: KeptWrite): Promise<boolean> {
  try {
    await write();
  } catch (error: unknown) {
    if (isUnreachable(error)) return false;
    console.error(
      `❌ [ArchiveWrites] ${label} refused by Mongo: ${errorMessage(error)}`,
    );
  }
  return true;
}

async function landOldestWrite(): Promise<boolean> {
  const entry = kept[0];
  if (!(await attemptKept(entry))) return false;
  // The bound may have let this one go while it was being written.
  if (kept[0] === entry) kept.shift();
  return true;
}

/**
 * Returns false when Mongo still cannot be reached. What it refuses goes
 * back to the pending ones, and into `refused` for this round.
 */
async function landDeletions(
  ids: string[],
  refused: Set<string>,
): Promise<boolean> {
  // Taken out first: one asked for again meanwhile has to be marked again.
  for (const id of ids) pendingDeletions.delete(id);
  deletionsBeingRetried = ids.length;
  try {
    await setDeleted(deletionsMongo as MongoClient, ids);
  } catch (error: unknown) {
    for (const id of ids) pendingDeletions.add(id);
    if (isUnreachable(error)) return false;
    for (const id of ids) refused.add(id);
    console.error(
      `❌ [ArchiveWrites] Deletion of ${ids.length} message(s) refused by Mongo, trying again later: ${errorMessage(error)}`,
    );
  } finally {
    deletionsBeingRetried = 0;
  }
  return true;
}

async function drain(): Promise<void> {
  // Refused deletions wait for the next round, and hold no write up.
  const refused = new Set<string>();
  for (;;) {
    const deletionIds = [...pendingDeletions]
      .filter((id) => !refused.has(id))
      .slice(0, DELETION_BATCH);
    if (deletionIds.length === 0 && kept.length === 0) break;
    const landed =
      deletionIds.length > 0
        ? await landDeletions(deletionIds, refused)
        : await landOldestWrite();
    if (!landed) return;
  }
  stalledSinceMs = null;
  if (refused.size > 0) return;
  console.log("🗄️ [ArchiveWrites] Every kept archive write has landed");
}

/** Try the kept writes now, in order, up to the first that still fails. */
export function retryKeptWrites(): Promise<void> {
  if (!draining && keptWriteCount() === 0) return Promise.resolve();
  draining ??= drain().finally(() => {
    draining = null;
    scheduleRetry();
  });
  return draining;
}

/**
 * Write now, or keep the write for later when Mongo is unreachable. While
 * anything is kept, new writes line up behind it. Returns whether the write
 * landed; a write Mongo refused throws.
 */
export async function writeOrKeep(
  label: string,
  write: () => Promise<unknown>,
): Promise<boolean> {
  if (stalledSinceMs === null) {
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
): Promise<number> {
  const result = await mongo
    .db(MONGO_DB_NAME)
    .collection("Messages")
    .updateMany(
      { id: { $in: messageIds }, ...EXCLUDE_SOFT_DELETED },
      { $set: { isDeleted: true, deletedAt: new Date() } },
    );
  return result.modifiedCount;
}

function holdDeletions(mongo: MongoClient, messageIds: string[]): void {
  deletionsMongo = mongo;
  for (const id of messageIds) pendingDeletions.add(id);
  scheduleRetry();
}

/**
 * Mark now, or hold the ids and try again until Mongo takes them. A refusal
 * throws as well: it says nothing of the writes that follow.
 */
async function markOrHold(
  mongo: MongoClient,
  messageIds: string[],
): Promise<number> {
  if (stalledSinceMs === null) {
    try {
      const marked = await setDeleted(mongo, messageIds);
      for (const id of messageIds) pendingDeletions.delete(id);
      return marked;
    } catch (error: unknown) {
      if (!isUnreachable(error)) {
        holdDeletions(mongo, messageIds);
        throw error;
      }
      console.warn(
        `⚠️ [ArchiveWrites] Deletion of ${messageIds.length} message(s) not written (${errorMessage(error)}), keeping it to try again`,
      );
    }
  }
  holdDeletions(mongo, messageIds);
  stall();
  return 0;
}

/**
 * Remember deletions for as long as a write that started before them may
 * still land: with none waiting or running, that is a day.
 */
function rememberDeletions(messageIds: string[]): void {
  const nowMs = Date.now();
  for (const id of messageIds) deletions.set(id, nowMs);
  if (stalledSinceMs !== null || running.size > 0) return;
  for (const [id, heardMs] of deletions) {
    if (nowMs - heardMs > DELETION_MEMORY_MS) deletions.delete(id);
  }
}

/**
 * Mark messages deleted by their ids alone, keeping every document for the
 * audit trail (live readers filter with EXCLUDE_SOFT_DELETED). Returns how
 * many documents were marked now.
 */
export function markMessagesDeleted(
  mongo: MongoClient,
  messageIds: string[],
): Promise<number> {
  rememberDeletions(messageIds);
  return track(markOrHold(mongo, messageIds));
}

/**
 * After writing these messages: mark again the ones deleted meanwhile.
 * Returns how many are not marked yet; those are tried again.
 */
export async function remarkDeleted(
  mongo: MongoClient,
  messageIds: string[],
): Promise<number> {
  const deleted = messageIds.filter((id) => deletions.has(id));
  if (deleted.length === 0) return 0;
  try {
    await markOrHold(mongo, deleted);
  } catch (error: unknown) {
    console.error(
      `❌ [ArchiveWrites] ${deleted.length} deleted message(s) not marked yet: ${errorMessage(error)}`,
    );
  }
  return deleted.filter((id) => pendingDeletions.has(id)).length;
}

/**
 * Mark messages a scan found to be gone from Discord. Returns how many are
 * not marked yet; those are tried again.
 */
export function markMissing(
  mongo: MongoClient,
  messageIds: string[],
): Promise<number> {
  rememberDeletions(messageIds);
  return track(remarkDeleted(mongo, messageIds));
}

/** When writes started to be kept, or null while they all land. */
export function archiveStalledSinceMs(): number | null {
  return stalledSinceMs;
}

export function keptWriteCount(): number {
  return kept.length + pendingDeletions.size + deletionsBeingRetried;
}

/** When the longest running write was asked for, or null with none. */
export function oldestRunningWriteMs(): number | null {
  const [oldest] = running;
  return oldest?.sinceMs ?? null;
}

/** How many writes the bound let go since this was last asked. */
export function takeLostWriteCount(): number {
  const lost = lostWrites;
  lostWrites = 0;
  return lost;
}

/** Wait for the writes under way, then try the kept ones once more. */
export async function settleArchiveWrites(): Promise<void> {
  await Promise.allSettled([...running].map(({ work }) => work));
  await draining;
  await retryKeptWrites();
}
