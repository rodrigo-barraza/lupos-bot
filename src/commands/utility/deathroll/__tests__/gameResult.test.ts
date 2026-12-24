import type { Db } from "mongodb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collection, startOver } from "../../__tests__/support/gameHarness.ts";
import type { GameState } from "../types.ts";
import { RD_DECREASE_PER_GAME } from "../mmr.ts";

vi.mock(
  "#root/services/MongoService.ts",
  async () =>
    (await import("../../__tests__/support/gameHarness.ts")).mongoServiceMock,
);

const { payGame } = await import("../persistence.ts");
const { recountStreaks } = await import("../playerNumbers.ts");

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
});

describe("the rating's inactivity", () => {
  it("ends with the game, however late that is settled", async () => {
    for (const day of [0, 0.1, 0.2, 0.3]) await save("win", day);
    const { rd } = statsOf("player");
    await save("win", 10.3);
    expect(statsOf("player").rd).toBeCloseTo(
      (rd as number) + 10 - RD_DECREASE_PER_GAME,
    );
  });
});

describe("numbers that were stored before streaks were counted", () => {
  beforeEach(async () => {
    for (const day of [1, 2, 3]) await save("win", day);
    Object.assign(statsOf("player"), { bestStreak: 1, currentStreak: 1 });
  });

  it("are right again with the next game", async () => {
    await save("loss", 4);
    expect(statsOf("player")).toMatchObject({
      currentStreak: -1,
      bestStreak: 3,
    });
  });

  it("are corrected by the recount, which first only says how many", async () => {
    const db = { collection } as unknown as Db;
    expect(await recountStreaks(db, false)).toMatchObject({ corrected: 1 });
    expect(statsOf("player").bestStreak).toBe(1);
    expect(await recountStreaks(db, true)).toMatchObject({ corrected: 1 });
    expect(statsOf("player")).toMatchObject({
      currentStreak: 3,
      bestStreak: 3,
    });
    expect(await recountStreaks(db, true)).toMatchObject({ corrected: 0 });
  });

  it("are left to a game that is saved during the recount", async () => {
    const history = collection("DeathRollGameHistory");
    const find = history.find.bind(history);
    const db = { collection } as unknown as Db;
    const read = vi.spyOn(history, "find").mockImplementation((filter) => {
      const cursor = find(filter);
      const { toArray } = cursor;
      if (filter?.$or[0].winnerId !== "player") return cursor;
      cursor.toArray = async () => {
        const games = await toArray();
        read.mockRestore();
        await save("loss", 2.5);
        return games;
      };
      return cursor;
    });
    await recountStreaks(db, true);
    expect(statsOf("player")).toMatchObject({
      currentStreak: 1,
      bestStreak: 2,
    });
  });
});
