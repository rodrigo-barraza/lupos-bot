import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { giveBackCooldown, startCooldown } from "../CommandCooldowns.ts";

const NOW = Date.parse("2026-01-02T03:04:05Z");
const use = (commandName: string, id: string) => ({
  commandName,
  user: { id },
});

beforeEach(() => vi.useFakeTimers({ now: NOW }));
afterEach(() => vi.useRealTimers());

describe("command cooldowns", () => {
  it("says when the wait ends, and does not extend it", () => {
    expect(startCooldown(use("shock", "1"), 300)).toBeNull();
    vi.advanceTimersByTime(60_000);
    expect(startCooldown(use("shock", "1"), 300)).toBe(NOW + 300_000);
    vi.advanceTimersByTime(240_000);
    expect(startCooldown(use("shock", "1"), 300)).toBeNull();
  });

  it("counts for one member and one command", () => {
    expect(startCooldown(use("roll", "1"), 300)).toBeNull();
    expect(startCooldown(use("roll", "2"), 300)).toBeNull();
    expect(startCooldown(use("draw", "1"), 300)).toBeNull();
  });

  it("lets a member try again when the command did nothing", () => {
    startCooldown(use("beatup", "1"), 300);
    giveBackCooldown(use("beatup", "1"));
    expect(startCooldown(use("beatup", "1"), 300)).toBeNull();
  });
});
