/**
 * Recording a finished deathroll within the transaction that settles it:
 * its history, the winner's gold and both players' stats.
 */

import config from "#root/config.ts";
import type { ClientSession, Document } from "mongodb";
import {
  computeLossStatsUpdate,
  computeWinStatsUpdate,
  getSeasonMMR,
} from "./mmr.ts";
import {
  computeDeathrollWinGold,
  getDeathrollCollections,
} from "./repository.ts";
import type { GameResult, GameState, UserStats } from "./types.ts";
import { payPot } from "../gold/goldEscrow.ts";
import { computeWagerPot } from "../gold/goldMath.ts";
import { creditGold } from "../gold/goldRepository.ts";

/** What the history calls a game: its challenge's message. */
export const recordIdOf = (guildId: string, messageId: string) =>
  `${guildId}_${messageId}`;

function buildGameRecord(
  gameId: string,
  guildId: string,
  game: GameState,
  result: GameResult,
) {
  const { endedAt } = result;
  return {
    gameId,
    guildId,
    channelId: game.channelId,
    initiatorId: game.initiator,
    initiatorName: game.initiatorName,
    opponentId: game.opponent,
    opponentName: game.opponentName,
    startingNumber: game.startingNumber,
    winnerId: result.winnerId,
    winnerName: result.winnerInfo.username,
    loserId: result.loserId,
    loserName: result.loserInfo.username,
    rolls: game.rolls,
    totalRolls: game.rolls.length,
    startedAt: game.startedAt,
    endedAt,
    duration: endedAt - game.startedAt,
    timeoutMultiplier: game.timeoutMultiplier || 1,
    wager: game.wager || 0,
    pot: game.wager > 0 ? computeWagerPot(game.wager, 2) : 0,
    season: config.DEATHROLL_SEASON,
    ...(result.endReason ? { endReason: result.endReason } : {}),
  };
}

/** Pays the house's win gold and, in a wagered game, the pot. */
async function payWinner(
  session: ClientSession,
  gameId: string,
  guildId: string,
  game: GameState,
  { winnerId, winnerInfo }: GameResult,
) {
  const { wager } = game;
  const winner = { userId: winnerId, userInfo: winnerInfo };
  await creditGold(session, guildId, {
    ...winner,
    amount: computeDeathrollWinGold(game.timeoutMultiplier || 1),
    reason: "deathroll_win",
    meta: { gameId },
  });
  if (wager > 0) {
    const pot = computeWagerPot(wager, 2);
    const meta = { gameId, wager };
    const stakes = game.stakes ?? [];
    await payPot(session, guildId, stakes, winner, pot, "deathroll_pot", meta);
  }
}

type HistoryGame = Pick<
  ReturnType<typeof buildGameRecord>,
  "gameId" | "winnerId" | "timeoutMultiplier" | "season" | "endedAt"
>;

/** A player's numbers after these games, in the order in which they ended. */
function replay(userId: string, games: HistoryGame[]) {
  let stats: Partial<UserStats> | null = null;
  for (const { winnerId, timeoutMultiplier, season, endedAt } of games) {
    const computeStats =
      winnerId === userId ? computeWinStatsUpdate : computeLossStatsUpdate;
    stats = {
      ...computeStats(stats, timeoutMultiplier, endedAt),
      mmrSeason: season,
      lastPlayedAt: endedAt,
    };
  }
  return stats;
}

/**
 * A player's numbers when a newer game of theirs was saved before this one:
 * what they would be if both had been saved in time. A rating or a best
 * streak that the history does not explain is older than the history. Such
 * a rating moves on from what it was, and such a streak stays.
 */
async function computeLateStatsUpdate(
  session: ClientSession,
  record: ReturnType<typeof buildGameRecord>,
  userId: string,
  current: Partial<UserStats>,
  onTop: ReturnType<typeof computeWinStatsUpdate>,
) {
  const { guildId, gameId } = record;
  const games = (await getDeathrollCollections()
    .gamesCollection.find(
      { guildId, $or: [{ winnerId: userId }, { loserId: userId }] },
      { session, projection: { rolls: 0 } },
    )
    .sort({ endedAt: 1 })
    .toArray()) as unknown as HistoryGame[];
  const before = replay(
    userId,
    games.filter((game) => game.gameId !== gameId),
  );
  const after = replay(userId, games)!;

  const had = getSeasonMMR(current);
  const explained = getSeasonMMR(before);
  const isExplained =
    explained.mmr === had.mmr && Math.abs(explained.rd - had.rd) < 1;
  const { mmr, rd } = isExplained ? getSeasonMMR(after) : onTop;
  const olderBest =
    current.bestStreak === before?.bestStreak ? 0 : (current.bestStreak ?? 0);
  return {
    mmr,
    rd,
    currentStreak: after.currentStreak,
    bestStreak: Math.max(olderBest, after.bestStreak ?? 0),
  };
}

/**
 * Updates MMR, RD, streaks & metadata of both players, once the game is in
 * the history. When a newer one of theirs was saved before it, that one
 * stays their last game.
 */
async function updateBothStats(
  session: ClientSession,
  record: ReturnType<typeof buildGameRecord>,
  { winnerInfo, loserInfo }: GameResult,
) {
  const { statsCollection } = getDeathrollCollections();
  const { guildId, endedAt, winnerId, loserId, timeoutMultiplier } = record;

  const update = async (
    userId: string,
    computeStats: typeof computeWinStatsUpdate | typeof computeLossStatsUpdate,
    names: Document,
  ) => {
    const player = { userId, guildId };
    const current = (await statsCollection.findOne(player, {
      session,
    })) as Partial<UserStats> | null;
    const stats = computeStats(current, timeoutMultiplier, endedAt);
    const isLate = current && endedAt < (current.lastPlayedAt ?? 0);
    const $set = {
      mmrSeason: config.DEATHROLL_SEASON,
      ...(isLate
        ? await computeLateStatsUpdate(session, record, userId, current, stats)
        : {
            ...stats,
            lastPlayedAt: endedAt,
            lastStartingNumber: record.startingNumber,
            ...names,
          }),
    };
    await statsCollection.updateOne(
      player,
      { $set, $setOnInsert: { createdAt: endedAt } },
      { session, upsert: true },
    );
  };

  await update(loserId, computeLossStatsUpdate, {
    username: loserInfo.username,
    displayName: loserInfo.displayName,
    lastOpponentId: winnerId,
    lastOpponentName: winnerInfo.username,
    lastGameResult: "loss",
  });
  await update(winnerId, computeWinStatsUpdate, {
    username: winnerInfo.username,
    displayName: winnerInfo.displayName,
    lastOpponentId: loserId,
    lastOpponentName: loserInfo.username,
    lastGameResult: "win",
  });
}

/**
 * Records a game's result and pays its winner. MMR uses a Glicko-2 inspired
 * system with K-factor scaled by Rating Deviation.
 */
export async function recordGameResult(
  session: ClientSession,
  guildId: string,
  game: GameState,
  result: GameResult,
) {
  const { gamesCollection } = getDeathrollCollections();
  const gameId = recordIdOf(guildId, game.messageId);

  const record = buildGameRecord(gameId, guildId, game, result);

  await gamesCollection.insertOne(record, { session });
  await payWinner(session, gameId, guildId, game, result);
  await updateBothStats(session, record, result);
}
