/**
 * A player's rating and streaks, counted from the history of their games.
 * The stored numbers are a copy of that count, for the commands to read.
 */

import type { ClientSession, Collection, Db, Document } from "mongodb";
import { replayGames } from "./mmr.ts";
import type { HistoryGame } from "./mmr.ts";

/** The numbers of one player, or null when the history has no game of theirs. */
export async function countFromHistory(
  history: Collection,
  { guildId, userId }: Document,
  session?: ClientSession,
) {
  const games = await history
    .find(
      { guildId, $or: [{ winnerId: userId }, { loserId: userId }] },
      { session, projection: { rolls: 0 } },
    )
    .sort({ endedAt: 1 })
    .toArray();
  return replayGames(userId, games as unknown as HistoryGame[]);
}

/**
 * Corrects every stored copy that differs from the count. One that a game
 * changes meanwhile is left alone: that game stored the right numbers.
 */
export async function recountPlayers(db: Db, apply: boolean) {
  const players = db.collection("DeathRollUserStats");
  const history = db.collection("DeathRollGameHistory");
  const summary = {
    players: 0,
    alreadyRight: 0,
    corrected: 0,
    withoutGames: 0,
  };
  for (const player of await players.find({}).toArray()) {
    summary.players++;
    const counted = await countFromHistory(history, player);
    if (!counted) {
      summary.withoutGames++;
      continue;
    }
    const { mmr, currentStreak, bestStreak } = counted;
    if (
      player.mmr === mmr &&
      player.currentStreak === currentStreak &&
      player.bestStreak === bestStreak
    ) {
      summary.alreadyRight++;
      continue;
    }
    summary.corrected++;
    if (!apply) continue;
    const { _id, lastPlayedAt } = player;
    await players.updateOne(
      { _id, lastPlayedAt },
      { $set: { mmr, currentStreak, bestStreak } },
    );
  }
  return summary;
}
