// ============================================================
// schedule.test.ts — a failed run never ends a job
// ============================================================

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  millisecondsUntilMidnight,
  runEvery,
  runNowAndEveryMidnight,
} from "#root/jobs/schedule.ts";

const MINUTE = 60_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("runEvery", () => {
  it("keeps running after the first and later runs fail", async () => {
    const run = vi.fn().mockRejectedValue(new Error("no DNS yet"));
    runEvery("Test", MINUTE, run);
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(run).toHaveBeenCalledTimes(4);
  });

  it("never runs twice at once", async () => {
    let finish!: () => void;
    const run = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    runEvery("Test", MINUTE, run);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(run).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe("millisecondsUntilMidnight", () => {
  it("aims just past midnight in Los Angeles, whatever the season", () => {
    const next = (iso: string) => {
      const now = Date.parse(iso);
      return new Date(now + millisecondsUntilMidnight(now)).toISOString();
    };
    expect(next("2026-12-24T05:00:00Z")).toBe("2026-12-24T08:00:30.000Z");
    expect(next("2026-07-04T20:00:00Z")).toBe("2026-07-05T07:00:30.000Z");
    // The clocks go back during this day, which lasts 25 hours.
    expect(next("2026-11-01T07:30:00Z")).toBe("2026-11-02T08:00:30.000Z");
  });
});

describe("runNowAndEveryMidnight", () => {
  it("runs at once and then at midnight, not a day after the start", async () => {
    vi.setSystemTime(new Date("2027-01-01T00:20:00Z")); // 16:20 on Dec 31
    const run = vi.fn().mockResolvedValue(undefined);
    runNowAndEveryMidnight("Test", run);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(7 * 60 * MINUTE + 39 * MINUTE);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2 * MINUTE); // 00:01 on Jan 1
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("retries a failed run after 1, 2, 4… minutes until it works", async () => {
    vi.setSystemTime(new Date("2026-12-24T10:00:00Z"));
    const run = vi
      .fn()
      .mockRejectedValueOnce(new Error("down"))
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValue(undefined);
    runNowAndEveryMidnight("Test", run);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(run).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(3 * 60 * MINUTE);
    expect(run).toHaveBeenCalledTimes(3);
  });
});
