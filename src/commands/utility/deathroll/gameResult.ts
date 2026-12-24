/**
 * Recording a finished deathroll within the transaction that settles it:
 * its history, the winner's gold and both players' stats.
 */

import config from "#root/config.ts";
import type { ClientSession, Document } from "mongodb";
import {
  computeLossStatsUpdate,
  computeWinStatsUpdate,
  nextStreak,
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

/**
 * A player's streaks by the history, in the order in which the games ended.
 * The best one may be older than the history.
 */
async function recountStreaks(
  session: ClientSession,
  guildId: string,
  userId: string,
  storedBest = 0,
) {
  const games = await getDeathrollCollections()
    .gamesCollection.find(
      { guildId, $or: [{ winnerId: userId }, { loserId: userId }] },
      { session, projection: { winnerId: 1 } },
    )
    .sort({ endedAt: 1 })
    .toArray();
  let currentStreak = 0;
  let bestStreak = storedBest;
  for (const { winnerId } of games) {
    currentStreak = nextStreak(currentStreak, winnerId === userId);
    bestStreak = Math.max(bestStreak, currentStreak);
  }
  return { currentStreak, bestStreak };
}

/**
 * Updates MMR, RD, streaks & metadata of both players, once the game is in
 * the history. When a newer one of theirs was saved before it, that one
 * stays their last game, and their streaks are counted anew.
 */
async function updateBothStats(
  session: ClientSession,
  guildId: string,
  game: GameState,
  result: GameResult,
) {
  const { statsCollection } = getDeathrollCollections();
  const { endedAt, winnerId, loserId, winnerInfo, loserInfo } = result;
  const multiplier = game.timeoutMultiplier || 1;

  const update = async (
    userId: string,
    computeStats: typeof computeWinStatsUpdate | typeof computeLossStatsUpdate,
    names: Document,
  ) => {
    const player = { userId, guildId };
    const current = (await statsCollection.findOne(player, {
      session,
    })) as Partial<UserStats> | null;
    const stats = computeStats(current, multiplier, endedAt);
    const isLate = endedAt < (current?.lastPlayedAt ?? 0);
    const $set = {
      mmrSeason: config.DEATHROLL_SEASON,
      ...stats,
      ...(isLate
        ? await recountStreaks(session, guildId, userId, current?.bestStreak)
        : {
            lastPlayedAt: endedAt,
            lastStartingNumber: game.startingNumber,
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

  await gamesCollection.insertOne(
    buildGameRecord(gameId, guildId, game, result),
    { session },
  );
  await payWinner(session, gameId, guildId, game, result);
  await updateBothStats(session, guildId, game, result);
}
