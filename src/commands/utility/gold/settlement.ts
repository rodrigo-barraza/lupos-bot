/**
 * Finishing gold movements that Mongo did not take the first time, and
 * writing a game's crash snapshot in order.
 */

import utilities from "#root/utilities.ts";

/** Holds and snapshots older than this belong to a process that is gone. */
export const PROCESS_STARTED_AT = Date.now() - process.uptime() * 1000;

/** How long to wait before each further attempt at a failed settlement. */
export const SETTLE_RETRY_DELAYS_MS = [
  5_000, 30_000, 120_000, 600_000, 3_600_000,
];

async function tryToSettle(label: string, attempt: () => Promise<void>) {
  try {
    await attempt();
    return true;
  } catch (error: unknown) {
    console.error(
      `[gold] Could not settle ${label}:`,
      utilities.errorMessage(error),
    );
    return false;
  }
}

function retryLater(label: string, attempt: () => Promise<void>, tries = 0) {
  if (tries >= SETTLE_RETRY_DELAYS_MS.length) {
    console.error(`[gold] ${label} stays open until the next start`);
    return;
  }
  setTimeout(async () => {
    if (!(await tryToSettle(label, attempt))) {
      retryLater(label, attempt, tries + 1);
    }
  }, SETTLE_RETRY_DELAYS_MS[tries]).unref();
}

/**
 * Runs `attempt` now and, when it throws, again after each delay. Every
 * step inside must be safe to repeat (a keyed credit, a hold that closes
 * once). Never throws; resolves with whether the first attempt succeeded,
 * so the caller can word its message truthfully.
 */
export async function settleGold(
  label: string,
  attempt: () => Promise<void>,
): Promise<boolean> {
  if (await tryToSettle(label, attempt)) return true;
  retryLater(label, attempt);
  return false;
}

const lastWrites = new Map<string, Promise<boolean>>();

/**
 * Queues a write behind the earlier ones for the same `key`: a slow upsert
 * of a snapshot must not land after the delete that ended its game.
 * Never rejects; resolves with whether the write went through.
 */
export function writeInOrder(
  key: string,
  label: string,
  write: () => Promise<unknown>,
): Promise<boolean> {
  const run = async () => {
    try {
      await write();
      return true;
    } catch (error: unknown) {
      console.error(`${label}:`, utilities.errorMessage(error));
      return false;
    }
  };
  const current = (lastWrites.get(key) ?? Promise.resolve(true)).then(run);
  lastWrites.set(key, current);
  void current.then(() => {
    if (lastWrites.get(key) === current) lastWrites.delete(key);
  });
  return current;
}
