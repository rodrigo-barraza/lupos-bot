/**
 * MongoDB data access for deathroll: aggregation pipelines, stats fetches
 * and leaderboard queries.
 */

import config from "#root/config.ts";
import { getMongoDb } from "../commandUtils.ts";
import {
  applyTimeDecayRD,
  computePlayerProfile,
  getSeasonMMR,
  mmrMultiplier,
  calculateKFactor,
  gravityGainScale,
  gravityLossScale,
  MIN_MMR,
  MIN_RD,
  RD_DECREASE_PER_GAME,
  PLACEMENT_GAMES,
  UNRANKED_DISPLAY,
} from "./mmr.ts";
import type { GameState, PlayerProfile, UserStats } from "./types.ts";
import { DEATHROLL_WIN_GOLD, computeWagerPot } from "../gold/goldMath.ts";

/**
 * Gold paid to a 1v1 deathroll winner, scaled by the same compressed
 * multiplier the MMR system uses for Double-or-Nothing games.
 */
export function computeDeathrollWinGold(timeoutMultiplier: number) {
  return Math.round(DEATHROLL_WIN_GOLD * mmrMultiplier(timeoutMultiplier));
}

// ─── Collections ──────────────────────────────────────────────────────

export function getDeathrollCollections() {
  const db = getMongoDb();
  return {
    statsCollection: db.collection("DeathRollUserStats"),
    gamesCollection: db.collection("DeathRollGameHistory"),
  };
}

// ─── Game History Aggregation ─────────────────────────────────────────

/**
 * Aggregates a single player's stats from DeathRollGameHistory.
 * Returns wins, losses, totalGames, mmrWins, mmrLosses, multiplier stats,
 * lastPlayedAt, and createdAt — all derived from game records.
 */
export async function aggregatePlayerStats(guildId: string, userId: string) {
  const { gamesCollection } = getDeathrollCollections();
  const season = config.DEATHROLL_SEASON;
  const results = await gamesCollection
    .aggregate([
      {
        $match: {
          guildId,
          season,
          $or: [{ winnerId: userId }, { loserId: userId }],
        },
      },
      {
        $group: {
          _id: null,
          wins: { $sum: { $cond: [{ $eq: ["$winnerId", userId] }, 1, 0] } },
          losses: { $sum: { $cond: [{ $eq: ["$loserId", userId] }, 1, 0] } },
          mmrWins: {
            $sum: {
              $cond: [
                { $eq: ["$winnerId", userId] },
                { $ifNull: ["$timeoutMultiplier", 1] },
                0,
              ],
            },
          },
          mmrLosses: {
            $sum: {
              $cond: [
                { $eq: ["$loserId", userId] },
                { $ifNull: ["$timeoutMultiplier", 1] },
                0,
              ],
            },
          },
          multiplierWins: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$winnerId", userId] },
                    { $gt: ["$timeoutMultiplier", 1] },
                  ],
                },
                1,
                0,
              ],
            },
          },
          multiplierLosses: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$loserId", userId] },
                    { $gt: ["$timeoutMultiplier", 1] },
                  ],
                },
                1,
                0,
              ],
            },
          },
          lastPlayedAt: { $max: "$endedAt" },
          createdAt: { $min: "$startedAt" },
        },
      },
    ])
    .toArray();

  const aggregation = results[0];
  if (!aggregation) return null;

  return {
    wins: aggregation.wins,
    losses: aggregation.losses,
    totalGames: aggregation.wins + aggregation.losses,
    mmrWins: aggregation.mmrWins,
    mmrLosses: aggregation.mmrLosses,
    multiplierWins: aggregation.multiplierWins,
    multiplierLosses: aggregation.multiplierLosses,
    multiplierGames: aggregation.multiplierWins + aggregation.multiplierLosses,
    lastPlayedAt: aggregation.lastPlayedAt,
    createdAt: aggregation.createdAt,
  };
}

interface AggregatedPlayerDoc {
  _id: string;
  wins: number;
  losses: number;
  mmrWins: number;
  mmrLosses: number;
  multiplierWins: number;
  multiplierLosses: number;
  lastPlayedAt: number;
  createdAt: number;
}

/** A game as one of its two players saw it, before `$unwind`. */
function playerRecord(role: "winner" | "loser") {
  return {
    userId: `$${role}Id`,
    username: `$${role}Name`,
    result: role === "winner" ? "win" : "loss",
    multiplier: { $ifNull: ["$timeoutMultiplier", 1] },
    endedAt: "$endedAt",
    startedAt: "$startedAt",
  };
}

/** Accumulators over the unwound records of one result, win or loss. */
function sumOverResult(result: "win" | "loss") {
  const isResult = { $eq: ["$players.result", result] };
  return {
    games: { $sum: { $cond: [isResult, 1, 0] } },
    multipliers: { $sum: { $cond: [isResult, "$players.multiplier", 0] } },
    multiplierGames: {
      $sum: {
        $cond: [
          { $and: [isResult, { $gt: ["$players.multiplier", 1] }] },
          1,
          0,
        ],
      },
    },
  };
}

/**
 * Aggregates all players' stats from DeathRollGameHistory for leaderboard.
 * Each game doc is split into a winner and loser record, then grouped per player.
 */
export async function aggregateAllPlayerStats(guildId: string) {
  const { gamesCollection } = getDeathrollCollections();
  const season = config.DEATHROLL_SEASON;
  const wins = sumOverResult("win");
  const losses = sumOverResult("loss");
  const results = (await gamesCollection
    .aggregate([
      { $match: { guildId, season } },
      {
        $project: {
          players: [playerRecord("winner"), playerRecord("loser")],
        },
      },
      { $unwind: "$players" },
      {
        $group: {
          _id: "$players.userId",
          wins: wins.games,
          losses: losses.games,
          mmrWins: wins.multipliers,
          mmrLosses: losses.multipliers,
          multiplierWins: wins.multiplierGames,
          multiplierLosses: losses.multiplierGames,
          lastPlayedAt: { $max: "$players.endedAt" },
          createdAt: { $min: "$players.startedAt" },
        },
      },
    ])
    .toArray()) as unknown as AggregatedPlayerDoc[];

  return results.map((r: AggregatedPlayerDoc) => ({
    userId: r._id,
    wins: r.wins,
    losses: r.losses,
    totalGames: r.wins + r.losses,
    mmrWins: r.mmrWins,
    mmrLosses: r.mmrLosses,
    multiplierWins: r.multiplierWins,
    multiplierLosses: r.multiplierLosses,
    multiplierGames: r.multiplierWins + r.multiplierLosses,
    lastPlayedAt: r.lastPlayedAt,
    createdAt: r.createdAt,
  }));
}

// ─── Data Access Functions ────────────────────────────────────────────

export async function fetchSinglePlayerStats(guildId: string, userId: string) {
  try {
    const { statsCollection } = getDeathrollCollections();
    const [historyStats, userStats] = await Promise.all([
      aggregatePlayerStats(guildId, userId),
      statsCollection.findOne({
        userId,
        guildId,
      }) as unknown as Partial<UserStats> | null,
    ]);

    if (!historyStats) return computePlayerProfile(null);

    const { mmr, rd } = getSeasonMMR(userStats);
    const decayedRD = applyTimeDecayRD(rd, userStats?.lastPlayedAt);

    return computePlayerProfile({
      ...historyStats,
      mmr,
      rd: decayedRD,
      currentStreak: userStats?.currentStreak || 0,
      bestStreak: userStats?.bestStreak || 0,
    });
  } catch (error: unknown) {
    console.error("Error fetching deathroll stats:", error);
    return null;
  }
}

/** What a player brings into a game, their rating decayed to now. */
interface PlayerStanding {
  history: Awaited<ReturnType<typeof aggregatePlayerStats>>;
  userStats: Partial<UserStats> | null;
  mmr: number;
  rd: number;
}

/** Both players' standings, read side by side. */
async function readStandings(
  guildId: string,
  firstId: string,
  secondId: string,
): Promise<[PlayerStanding, PlayerStanding]> {
  const { statsCollection } = getDeathrollCollections();
  const readUserStats = (userId: string) =>
    statsCollection.findOne({
      userId,
      guildId,
    }) as unknown as Promise<Partial<UserStats> | null>;
  const [firstHistory, secondHistory, firstUserStats, secondUserStats] =
    await Promise.all([
      aggregatePlayerStats(guildId, firstId),
      aggregatePlayerStats(guildId, secondId),
      readUserStats(firstId),
      readUserStats(secondId),
    ]);
  const standing = (
    history: PlayerStanding["history"],
    userStats: PlayerStanding["userStats"],
  ) => {
    const { mmr, rd } = getSeasonMMR(userStats);
    return {
      history,
      userStats,
      mmr,
      rd: applyTimeDecayRD(rd, userStats?.lastPlayedAt),
    };
  };
  return [
    standing(firstHistory, firstUserStats),
    standing(secondHistory, secondUserStats),
  ];
}

function profileOf({ history, userStats, mmr, rd }: PlayerStanding) {
  return computePlayerProfile({
    ...(history || {}),
    mmr,
    rd,
    currentStreak: userStats?.currentStreak || 0,
    bestStreak: userStats?.bestStreak || 0,
  });
}

export async function fetchMidGameStats(
  guildId: string,
  initiatorId: string,
  opponentId: string,
) {
  try {
    const [initiator, opponent] = await readStandings(
      guildId,
      initiatorId,
      opponentId,
    );
    return {
      initiator: profileOf(initiator),
      opponent: profileOf(opponent),
    };
  } catch (error: unknown) {
    console.error("Error fetching mid-game deathroll stats:", error);
    return null;
  }
}

export async function fetchHeadToHead(
  guildId: string,
  player1Id: string,
  player2Id: string,
) {
  try {
    const { gamesCollection } = getDeathrollCollections();
    const season = config.DEATHROLL_SEASON;
    const [p1Wins, p2Wins] = await Promise.all([
      gamesCollection.countDocuments({
        guildId,
        season,
        winnerId: player1Id,
        loserId: player2Id,
      }),
      gamesCollection.countDocuments({
        guildId,
        season,
        winnerId: player2Id,
        loserId: player1Id,
      }),
    ]);
    return { player1Wins: p1Wins, player2Wins: p2Wins };
  } catch (error: unknown) {
    console.error("Error fetching H2H:", error);
    return null;
  }
}

/**
 * The profile a player will have once this game is counted, which is not
 * saved yet when it is shown.
 */
function predictProfile(
  { history, mmr, rd }: PlayerStanding,
  result: "win" | "loss",
  multiplier: number,
) {
  const k = calculateKFactor(rd);
  const mmrMult = mmrMultiplier(multiplier);
  const won = result === "win";
  return computePlayerProfile({
    ...(history || {}),
    ...(won
      ? { wins: (history?.wins || 0) + 1 }
      : { losses: (history?.losses || 0) + 1 }),
    totalGames: (history?.totalGames || 0) + 1,
    mmr: won
      ? Math.round(mmr + k * mmrMult * gravityGainScale(mmr))
      : Math.max(
          MIN_MMR,
          Math.round(mmr - k * mmrMult * gravityLossScale(mmr)),
        ),
    rd: Math.max(MIN_RD, rd - RD_DECREASE_PER_GAME),
  });
}

function describeRank(profile: PlayerProfile) {
  const { emoji, title } = profile.isPlacement
    ? UNRANKED_DISPLAY
    : profile.rank;
  return `${emoji} ${title}`;
}

/** `change`: the difference as it is shown, with its sign and its arrow. */
function describeMmr(profile: PlayerProfile, change: string) {
  if (!profile.isPlacement) return ` (${profile.mmr} MMR, ${change})`;
  const gamesLeft = PLACEMENT_GAMES - profile.totalGames;
  return ` (${gamesLeft} game${gamesLeft !== 1 ? "s" : ""} until ranked)`;
}

export async function buildEndGameData(
  guildId: string,
  game: GameState,
  winnerId: string,
  loserId: string,
) {
  try {
    const [winner, loser] = await readStandings(guildId, winnerId, loserId);
    const multiplier = game.timeoutMultiplier || 1;

    const winnerPre = profileOf(winner);
    const loserPre = profileOf(loser);
    const winnerPost = predictProfile(winner, "win", multiplier);
    const loserPost = predictProfile(loser, "loss", multiplier);

    const winnerMmrDiff = winnerPost.mmr - winnerPre.mmr;
    const loserMmrDiff = loserPost.mmr - loserPre.mmr;
    const multiplierLabel = multiplier > 1 ? ` [${multiplier}x]` : "";

    return {
      winner: { wins: winnerPost.wins, losses: winnerPost.losses },
      loser: { wins: loserPost.wins, losses: loserPost.losses },
      winnerRank: describeRank(winnerPost),
      loserRank: describeRank(loserPost),
      winnerMmrChange: describeMmr(
        winnerPost,
        `+${winnerMmrDiff}${multiplierLabel} ↑`,
      ),
      loserMmrChange: describeMmr(
        loserPost,
        `${loserMmrDiff}${multiplierLabel} ↓`,
      ),
      winnerStreak: Math.max(0, winnerPre.currentStreak) + 1,
      loserStreak: Math.min(0, loserPre.currentStreak) - 1,
      winnerGold: computeDeathrollWinGold(multiplier),
      winnerPot: game.wager > 0 ? computeWagerPot(game.wager, 2) : 0,
    };
  } catch (error: unknown) {
    console.error("Error building end game data:", error);
    return null;
  }
}

// ─── Leaderboard & Rivals ─────────────────────────────────────────────

export async function fetchTopRivals(
  guildId: string,
  userId: string,
  limit: number = 3,
) {
  try {
    const { gamesCollection } = getDeathrollCollections();
    const season = config.DEATHROLL_SEASON;
    return await gamesCollection
      .aggregate([
        {
          $match: {
            guildId,
            season,
            $or: [{ winnerId: userId }, { loserId: userId }],
          },
        },
        {
          $project: {
            opponentId: {
              $cond: {
                if: { $eq: ["$winnerId", userId] },
                then: "$loserId",
                else: "$winnerId",
              },
            },
            opponentName: {
              $cond: {
                if: { $eq: ["$winnerId", userId] },
                then: "$loserName",
                else: "$winnerName",
              },
            },
            won: { $eq: ["$winnerId", userId] },
          },
        },
        {
          $group: {
            _id: "$opponentId",
            name: { $last: "$opponentName" },
            games: { $sum: 1 },
            winsAgainst: { $sum: { $cond: ["$won", 1, 0] } },
          },
        },
        { $sort: { games: -1 } },
        { $limit: limit },
      ])
      .toArray();
  } catch (error: unknown) {
    console.error("Error fetching top rivals:", error);
    return [];
  }
}

export interface LeaderboardPlayer {
  userId: string;
  wins: number;
  losses: number;
  totalGames: number;
  mmrWins: number;
  mmrLosses: number;
  multiplierWins: number;
  multiplierLosses: number;
  multiplierGames: number;
  lastPlayedAt: number;
  createdAt: number;
}

export interface RankedPlayer {
  userId: string;
  profile: PlayerProfile;
}

export async function fetchLeaderboard(guildId: string, limit: number = 20) {
  try {
    const { statsCollection } = getDeathrollCollections();
    const [historyStatsRaw, userStatsList] = await Promise.all([
      aggregateAllPlayerStats(guildId),
      statsCollection.find({ guildId }).toArray(),
    ]);

    const historyStats = historyStatsRaw as unknown as LeaderboardPlayer[];

    if (historyStats.length === 0) {
      return { players: [], ranked: [], totalGamesPlayed: 0 };
    }

    const userStatsMap = new Map<string, Partial<UserStats>>(
      userStatsList.map((s) => [
        s.userId as string,
        s as unknown as Partial<UserStats>,
      ]),
    );

    let ranked: RankedPlayer[] = historyStats
      .map((hs) => {
        const userStatsEntry = userStatsMap.get(hs.userId) || {};
        const { mmr, rd } = getSeasonMMR(userStatsEntry);
        return {
          userId: hs.userId,
          profile: computePlayerProfile({
            ...hs,
            mmr,
            rd: applyTimeDecayRD(rd, userStatsEntry.lastPlayedAt),
            currentStreak: userStatsEntry.currentStreak || 0,
            bestStreak: userStatsEntry.bestStreak || 0,
          }),
        };
      })
      .sort(
        (a: RankedPlayer, b: RankedPlayer) => b.profile.mmr - a.profile.mmr,
      );

    if (limit && limit > 0) {
      ranked = ranked.slice(0, limit);
    }

    // Each game has exactly one winner, so sum of wins = total games
    const totalGamesPlayed = historyStats.reduce(
      (sum: number, p: LeaderboardPlayer) => sum + p.wins,
      0,
    );
    return { players: historyStats, ranked, totalGamesPlayed };
  } catch (error: unknown) {
    console.error("Error fetching leaderboard:", error);
    return { players: [], ranked: [], totalGamesPlayed: 0 };
  }
}
