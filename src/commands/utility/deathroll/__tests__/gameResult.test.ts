import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import config from "#root/config.ts";
import { collection, startOver } from "../../__tests__/support/gameHarness.ts";
import type { GameState } from "../types.ts";
import { MIN_RD, RD_DECREASE_PER_GAME } from "../mmr.ts";

vi.mock(
  "#root/services/MongoService.ts",
  async () =>
    (await import("../../__tests__/support/gameHarness.ts")).mongoServiceMock,
);

const { payGame } = await import("../persistence.ts");

const DAY = 24 * 60 * 60_000;
const GUILD = "guild";
/** When the player's games of these tests began. */
let start = 0;

const statsOf = (userId: string) =>
  collection("DeathRollUserStats").documents.find(
    (document) => document.userId === userId,
  )!;

/** Settles a game of the player's that ended on that day. */
async function save(result: "win" | "loss", day: number) {
  const opponent = `opponent-${day}`;
  const [winnerId, loserId] =
    result === "win" ? ["player", opponent] : [opponent, "player"];
  const named = (id: string) => ({ username: id, displayName: id });
  const game = { messageId: `m${day}`, rolls: [], wager: 0 };
  await payGame(`game-${day}`, GUILD, game as unknown as GameState, {
    endedAt: start + day * DAY,
    winnerId,
    loserId,
    winnerInfo: named(winnerId),
    loserInfo: named(loserId),
  });
}

/** What was known of the player when these games began. */
function played(extra: Record<string, unknown> = {}) {
  collection("DeathRollUserStats").documents.push({
    userId: "player",
    guildId: GUILD,
    mmr: 1000,
    rd: 100,
    mmrSeason: config.DEATHROLL_SEASON,
    lastPlayedAt: start,
    ...extra,
  });
}

beforeEach(() => {
  startOver();
  start = Date.now() - 30 * DAY;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a deathroll that is settled after a newer one", () => {
  it("makes two losses settled in reverse order a streak of two", async () => {
    await save("loss", 2);
    await save("loss", 1);
    expect(statsOf("player")).toMatchObject({
      currentStreak: -2,
      bestStreak: 0,
      lastOpponentId: "opponent-2",
      lastPlayedAt: start + 2 * DAY,
    });
  });

  it("raises the best streak by two late wins", async () => {
    await save("loss", 3);
    await save("win", 2);
    await save("win", 1);
    expect(statsOf("player")).toMatchObject({
      currentStreak: -1,
      bestStreak: 2,
      lastGameResult: "loss",
    });
  });

  it("counts no streak across an opposite result in between", async () => {
    await save("win", 3);
    await save("loss", 2);
    expect(statsOf("player").currentStreak).toBe(1);
    await save("win", 1);
    expect(statsOf("player")).toMatchObject({
      currentStreak: 1,
      bestStreak: 1,
    });
  });

  it("takes back a best streak that a late loss broke", async () => {
    await save("win", 1);
    await save("win", 3);
    expect(statsOf("player").bestStreak).toBe(2);
    await save("loss", 2);
    expect(statsOf("player")).toMatchObject({
      currentStreak: 1,
      bestStreak: 1,
    });
  });

  it("leaves the rating it would have left in time", async () => {
    const games = [
      ["loss", 1],
      ["win", 2],
      ["win", 5],
    ] as const;
    for (const [result, day] of games) await save(result, day);
    const { mmr, rd } = statsOf("player");
    startOver();
    for (const [result, day] of games.toReversed()) await save(result, day);
    expect(statsOf("player").mmr).toBe(mmr);
    expect(statsOf("player").rd).toBeCloseTo(rd as number);
  });

  it("moves a rating on that is older than the history", async () => {
    played({ mmr: 1200 });
    await save("win", 2);
    const { mmr } = statsOf("player");
    await save("loss", 1);
    expect(statsOf("player").mmr).toBeLessThan(mmr as number);
    expect(statsOf("player").mmr).toBeGreaterThan(1100);
  });

  it("keeps a best streak that is older than the history", async () => {
    played({ bestStreak: 7 });
    await save("win", 2);
    await save("win", 1);
    expect(statsOf("player")).toMatchObject({
      currentStreak: 2,
      bestStreak: 7,
    });
  });
});

describe("the rating's inactivity", () => {
  it("ends with the game, however late that is settled", async () => {
    played();
    await save("win", 10);
    expect(statsOf("player").rd).toBeCloseTo(100 + 10 - RD_DECREASE_PER_GAME);
  });

  it("is not added by a late game that is older than the last one", async () => {
    played({ rd: MIN_RD + 20 });
    await save("loss", -1);
    expect(statsOf("player").rd).toBeCloseTo(
      MIN_RD + 20 - RD_DECREASE_PER_GAME,
    );
  });
});
