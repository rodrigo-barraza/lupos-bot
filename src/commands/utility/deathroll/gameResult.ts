/**
 * Saving a finished deathroll: its history record, the winner's gold and
 * both players' stats, as one settlement that can be repeated until all of
 * it went through.
 */

import config from "#root/config.ts";
import type { Collection, Document, ObjectId } from "mongodb";
import { computeLossStatsUpdate, computeWinStatsUpdate } from "./mmr.ts";
import {
  computeDeathrollWinGold,
  getDeathrollCollections,
} from "./repository.ts";
import type { GameResult, GameState, UserStats } from "./types.ts";
import { payPot } from "../gold/goldEscrow.ts";
import { computeWagerPot } from "../gold/goldMath.ts";
import { adjustGold } from "../gold/goldRepository.ts";

/**
 * Applies one game to a player's stats with optimistic concurrency:
 * reads the current doc, computes the update from it, then writes with a
 * filter pinned to the previously-read MMR value. On a lost race (another
 * game ended for the same player in between) it re-reads and retries once.
 * A game that is already counted there is not counted again.
 */
async function updatePlayerStatsAtomic(
  statsCollection: Collection,
  player: { userId: string; guildId: string },
  gameId: string,
  buildUpdate: (current: Partial<UserStats> | null) => {
    $set: Document;
    $setOnInsert: Document;
  },
) {
  const readStats = async () =>
    (await statsCollection.findOne(player)) as
      | (Partial<UserStats> & { _id: ObjectId })
      | null;
  const writeStats = (
    filter: Document,
    current: Partial<UserStats> | null,
    upsert: boolean,
  ) => {
    const { $set, $setOnInsert } = buildUpdate(current);
    return statsCollection.updateOne(
      filter,
      { $set: { ...$set, lastGameId: gameId }, $setOnInsert },
      { upsert },
    );
  };

  const current = await readStats();
  if (current?.lastGameId === gameId) return;
  if (current) {
    const mmrGuard =
      current.mmr === undefined ? { $exists: false } : current.mmr;
    const result = await writeStats(
      { _id: current._id, mmr: mmrGuard },
      current,
      false,
    );
    if (result.matchedCount > 0) return;
  } else {
    try {
      await writeStats(player, null, true);
      return;
    } catch (error: unknown) {
      if ((error as { code?: number }).code !== 11000) throw error;
      // Concurrent insert beat our upsert — recompute against the new doc.
    }
  }

  // Lost the race — re-read, recompute from fresh state, write once more.
  const fresh = await readStats();
  if (fresh?.lastGameId === gameId) return;
  await writeStats(player, fresh, true);
}

function buildGameRecord(
  gameId: string,
  guildId: string,
  game: GameState,
  result: GameResult,
  endedAt: number,
) {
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
  gameId: string,
  guildId: string,
  game: GameState,
  { winnerId, winnerInfo }: GameResult,
) {
  const win = await adjustGold(
    guildId,
    winnerId,
    computeDeathrollWinGold(game.timeoutMultiplier || 1),
    "deathroll_win",
    { userInfo: winnerInfo, meta: { gameId }, key: `${gameId}:win` },
  );
  if (!win.ok) throw new Error("win gold not paid");
  if (game.wager > 0) {
    await payPot(
      guildId,
      game.stakes ?? [],
      { userId: winnerId, userInfo: winnerInfo },
      computeWagerPot(game.wager, 2),
      "deathroll_pot",
      { gameId, wager: game.wager },
    );
  }
}

/** Updates MMR, RD, streaks & metadata of both players. */
async function updateBothStats(
  gameId: string,
  guildId: string,
  game: GameState,
  result: GameResult,
  now: number,
) {
  const { statsCollection } = getDeathrollCollections();
  const { winnerId, loserId, winnerInfo, loserInfo } = result;
  const multiplier = game.timeoutMultiplier || 1;
  const played = {
    lastPlayedAt: now,
    lastStartingNumber: game.startingNumber,
    mmrSeason: config.DEATHROLL_SEASON,
  };

  await updatePlayerStatsAtomic(
    statsCollection,
    { userId: loserId, guildId },
    gameId,
    (current) => ({
      $set: {
        ...played,
        ...computeLossStatsUpdate(current, multiplier),
        username: loserInfo.username,
        displayName: loserInfo.displayName,
        lastOpponentId: winnerId,
        lastOpponentName: winnerInfo.username,
        lastGameResult: "loss",
      },
      $setOnInsert: { createdAt: now, bestStreak: 0 },
    }),
  );
  await updatePlayerStatsAtomic(
    statsCollection,
    { userId: winnerId, guildId },
    gameId,
    (current) => ({
      $set: {
        ...played,
        ...computeWinStatsUpdate(current, multiplier),
        username: winnerInfo.username,
        displayName: winnerInfo.displayName,
        lastOpponentId: loserId,
        lastOpponentName: loserInfo.username,
        lastGameResult: "win",
      },
      $setOnInsert: { createdAt: now },
    }),
  );
}

/**
 * Saves a game's result and pays its winner. MMR uses a Glicko-2 inspired
 * system with K-factor scaled by Rating Deviation.
 *
 * Throws when Mongo did not take all of it. Repeating it completes what is
 * missing and nothing twice: the record's unique gameId says the game is
 * known, its `settled` flag that everything after it went through.
 */
export async function saveGameResult(
  guildId: string,
  game: GameState,
  result: GameResult,
) {
  const { gamesCollection } = getDeathrollCollections();
  const now = Date.now();
  const gameId = `${guildId}_${game.messageId}`;

  try {
    await gamesCollection.insertOne({
      ...buildGameRecord(gameId, guildId, game, result, now),
      settled: false,
    });
  } catch (error: unknown) {
    if ((error as { code?: number }).code !== 11000) throw error;
    const saved = await gamesCollection.findOne({ gameId });
    // Records from before the flag were written along with their payout.
    if (saved?.settled !== false) {
      console.warn(
        `[deathroll] Game ${gameId} already saved — skipping duplicate save`,
      );
      return;
    }
  }

  await payWinner(gameId, guildId, game, result);
  await updateBothStats(gameId, guildId, game, result, now);
  await gamesCollection.updateOne({ gameId }, { $set: { settled: true } });
}
