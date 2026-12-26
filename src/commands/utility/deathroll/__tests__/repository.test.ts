import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GameState } from "../types.ts";

type Row = Record<string, unknown>;

/** What each player's aggregated history and saved rating come back as. */
let histories: Record<string, Row | undefined>;
let ratings: Record<string, Row | null>;
let leaderboardRows: Row[];
const pipelines: Row[][] = [];

const gamesCollection = {
  aggregate(pipeline: Row[]) {
    pipelines.push(pipeline);
    const { $or } = pipeline[0].$match as { $or?: { winnerId?: string }[] };
    const history = $or && histories[$or[0].winnerId!];
    return {
      toArray: async () => ($or ? (history ? [history] : []) : leaderboardRows),
    };
  },
};
const statsCollection = {
  findOne: async ({ userId }: { userId: string }) => ratings[userId] ?? null,
};

vi.mock("../../commandUtils.ts", () => ({
  getMongoDb: () => ({
    collection: (name: string) =>
      name === "DeathRollUserStats" ? statsCollection : gamesCollection,
  }),
}));

const { default: config } = await import("#root/config.ts");
const { aggregateAllPlayerStats, buildEndGameData, fetchMidGameStats } =
  await import("../repository.ts");

const played = (wins: number, losses: number): Row => ({
  wins,
  losses,
  mmrWins: wins,
  mmrLosses: losses,
  multiplierWins: 0,
  multiplierLosses: 0,
});
const rated = (mmr: number, currentStreak: number): Row => ({
  mmr,
  rd: 100,
  mmrSeason: config.DEATHROLL_SEASON,
  currentStreak,
  bestStreak: Math.max(0, currentStreak),
  lastPlayedAt: Date.now(),
});
const game = (extra: Partial<GameState> = {}) =>
  ({ timeoutMultiplier: 1, wager: 0, ...extra }) as GameState;
const endGame = async (extra?: Partial<GameState>) =>
  (await buildEndGameData("guild", game(extra), "winner", "loser"))!;

beforeEach(() => {
  histories = { winner: played(20, 10), loser: played(10, 20) };
  ratings = { winner: rated(1200, 2), loser: rated(1100, -3) };
  leaderboardRows = [];
  pipelines.length = 0;
});

describe("buildEndGameData", () => {
  it("counts the game that is not saved yet", async () => {
    const data = await endGame();
    expect(data.winner).toEqual({ wins: 21, losses: 10 });
    expect(data.loser).toEqual({ wins: 10, losses: 21 });
  });

  it("carries a streak on, and turns one that broke", async () => {
    expect(await endGame()).toMatchObject({ winnerStreak: 3, loserStreak: -4 });
    ratings = { winner: rated(1200, -5), loser: rated(1100, 6) };
    expect(await endGame()).toMatchObject({ winnerStreak: 1, loserStreak: -1 });
  });

  it("shows what the rating gained and lost", async () => {
    const data = await endGame();
    expect(data.winnerMmrChange).toMatch(/^ \(1\d{3} MMR, \+\d+ ↑\)$/);
    expect(data.loserMmrChange).toMatch(/^ \(\d+ MMR, -\d+ ↓\)$/);
  });

  it("names the multiplier of a doubled game", async () => {
    const data = await endGame({ timeoutMultiplier: 4 });
    expect(data.winnerMmrChange).toContain(" [4x] ↑)");
    expect(data.loserMmrChange).toContain(" [4x] ↓)");
  });

  it("counts down to a rank for a newcomer", async () => {
    histories = {};
    ratings = {};
    const data = await endGame();
    expect(data.winner).toEqual({ wins: 1, losses: 0 });
    expect(data.winnerMmrChange).toMatch(/^ \(\d+ games? until ranked\)$/);
    expect(data.winnerRank).toBe(data.loserRank);
  });

  it("holds a pot only when something was staked", async () => {
    expect((await endGame()).winnerPot).toBe(0);
    expect((await endGame({ wager: 50 })).winnerPot).toBe(90);
  });

  it("comes to nothing when the database does not answer", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(statsCollection, "findOne").mockRejectedValueOnce(new Error("no"));
    expect(
      await buildEndGameData("guild", game(), "winner", "loser"),
    ).toBeNull();
    expect(error).toHaveBeenCalledOnce();
    vi.restoreAllMocks();
  });
});

describe("fetchMidGameStats", () => {
  it("gives each player their own record, rating and streak", async () => {
    const stats = await fetchMidGameStats("guild", "winner", "loser");
    expect(stats!.initiator).toMatchObject({
      wins: 20,
      losses: 10,
      mmr: 1200,
      currentStreak: 2,
    });
    expect(stats!.opponent).toMatchObject({
      wins: 10,
      losses: 20,
      mmr: 1100,
      currentStreak: -3,
    });
  });
});

describe("aggregateAllPlayerStats", () => {
  it("adds up what the rows leave to be added", async () => {
    leaderboardRows = [
      { _id: "a", ...played(3, 2), multiplierWins: 2, multiplierLosses: 1 },
    ];
    expect(await aggregateAllPlayerStats("guild")).toEqual([
      expect.objectContaining({
        userId: "a",
        totalGames: 5,
        multiplierGames: 3,
      }),
    ]);
    expect(pipelines[0][0]).toEqual({
      $match: { guildId: "guild", season: config.DEATHROLL_SEASON },
    });
  });
});
