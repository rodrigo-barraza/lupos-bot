/**
 * Recording a finished deathroll within the transaction that settles it:
 * its history, the winner's gold and both players' stats.
 */

import config from "#root/config.ts";
import type { ClientSession, Document } from "mongodb";
import { countFromHistory } from "./playerNumbers.ts";
import {
  computeDeathrollWinGold,
  getDeathrollCollections,
} from "./repository.ts";
import type { GameResult, GameState } from "./types.ts";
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
 * Stores both players' numbers, once the game is in the history. They are
 * counted from there, so games may be saved in any order.
 */
async function updateBothStats(
  session: ClientSession,
  record: ReturnType<typeof buildGameRecord>,
  { winnerInfo, loserInfo }: GameResult,
) {
  const { statsCollection, gamesCollection } = getDeathrollCollections();
  const { guildId, endedAt, winnerId, loserId } = record;

  const update = async (userId: string, lastGame: Document) => {
    const player = { userId, guildId };
    const { numbers, lastGameId } = await countFromHistory(
      gamesCollection,
      player,
      session,
    );
    await statsCollection.updateOne(
      player,
      {
        $set: {
          ...numbers,
          ...(lastGameId === record.gameId && {
            lastStartingNumber: record.startingNumber,
            ...lastGame,
          }),
        },
        $setOnInsert: { createdAt: endedAt },
      },
      { session, upsert: true },
    );
  };

  await update(loserId, {
    username: loserInfo.username,
    displayName: loserInfo.displayName,
    lastOpponentId: winnerId,
    lastOpponentName: winnerInfo.username,
    lastGameResult: "loss",
  });
  await update(winnerId, {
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
