/**
 * Trying again, for gold whose owner is written down in Mongo: the hold on
 * a wallet, the snapshot of a game. A restart in between loses nothing.
 */

import utilities from "#root/utilities.ts";

/** Holds and snapshots older than this belong to a process that is gone. */
export const PROCESS_STARTED_AT = Date.now() - process.uptime() * 1000;

const FIRST_RETRY_MS = 5_000;
const LAST_RETRY_MS = 5 * 60_000;

/**
 * Runs `attempt` until it succeeds, waiting longer each time; it must be
 * safe to repeat. Never rejects: resolves with whether the first attempt
 * did it, so that the caller can word its message truthfully.
 */
export async function settleGold(
  label: string,
  attempt: () => Promise<unknown>,
  retryMs = FIRST_RETRY_MS,
): Promise<boolean> {
  try {
    await attempt();
    return true;
  } catch (error: unknown) {
    console.error(
      `[gold] Could not settle ${label}:`,
      utilities.errorMessage(error),
    );
    setTimeout(
      () =>
        void settleGold(label, attempt, Math.min(retryMs * 2, LAST_RETRY_MS)),
      retryMs,
    ).unref();
    return false;
  }
}
