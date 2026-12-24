// ============================================================
// schedule — how a job repeats
// ============================================================
// The first run of a job happens right after a restart, when the network
// is at its least reliable. So the timer is always armed before that run,
// and every run is caught: one failure costs one run, never the schedule.
// ============================================================

import TemporalHelpers from "#root/utilities/TemporalHelpers.ts";

const FIRST_RETRY_MS = 60_000;
const LAST_RETRY_MS = 60 * 60_000;
/** Past midnight by this much, so timer drift cannot land on the day before. */
const MIDNIGHT_MARGIN_MS = 30_000;

/** Milliseconds until just after the next midnight in the bot's timezone. */
export function millisecondsUntilMidnight(nowMs = Date.now()): number {
  const nextDay = TemporalHelpers.fromMillis(nowMs)
    .add({ days: 1 })
    .startOfDay();
  return nextDay.epochMilliseconds - nowMs + MIDNIGHT_MARGIN_MS;
}

/**
 * Run now and then every `intervalMs`. A run still going when the timer
 * fires is not stacked: that tick is skipped.
 */
export function runEvery(
  name: string,
  intervalMs: number,
  run: () => Promise<unknown>,
): void {
  let isRunning = false;
  const tick = async () => {
    if (isRunning) return;
    isRunning = true;
    try {
      await run();
    } catch (error: unknown) {
      console.error(
        `❌ [${name}] Run failed, the next one is scheduled:`,
        error,
      );
    } finally {
      isRunning = false;
    }
  };
  setInterval(() => void tick(), intervalMs);
  void tick();
}

/**
 * Run now and after every midnight. A run that throws is tried again after
 * a minute, then after twice as long each time, up to an hour.
 */
export function runNowAndEveryMidnight(
  name: string,
  run: () => Promise<unknown>,
): void {
  let retryDelayMs = FIRST_RETRY_MS;
  let retryTimer: NodeJS.Timeout | undefined;
  // Runs queue behind each other: one that is still going at midnight
  // belongs to the old day, so the new day's run waits and then happens.
  let lastRun: Promise<void> = Promise.resolve();

  const start = () => {
    lastRun = lastRun.then(async () => {
      clearTimeout(retryTimer);
      try {
        await run();
        retryDelayMs = FIRST_RETRY_MS;
      } catch (error: unknown) {
        console.error(
          `❌ [${name}] Run failed, trying again in ${retryDelayMs / 60_000} min:`,
          error,
        );
        retryTimer = setTimeout(start, retryDelayMs);
        retryDelayMs = Math.min(retryDelayMs * 2, LAST_RETRY_MS);
      }
    });
  };
  const armMidnight = () => {
    setTimeout(() => {
      armMidnight();
      retryDelayMs = FIRST_RETRY_MS;
      start();
    }, millisecondsUntilMidnight());
  };

  armMidnight();
  start();
}
