/**
 * A player's rating and streaks, counted from the history of their games.
 * The stored numbers are a copy of that count, for the commands to read.
 */

import type { ClientSession, Collection, Db, Document } from "mongodb";
import { replayGames } from "./mmr.ts";
import type { HistoryGame } from "./mmr.ts";

/** One player's numbers by the history, and the last game that is in them. */
export async function countFromHistory(
  history: Collection,
  { guildId, userId }: Document,
  session?: ClientSession,
) {
  const games = (await history
    .find(
      { guildId, $or: [{ winnerId: userId }, { loserId: userId }] },
      { session, projection: { rolls: 0 } },
    )
    .sort({ endedAt: 1, gameId: 1 })
    .toArray()) as unknown as HistoryGame[];
  return {
    numbers: replayGames(userId, games),
    lastGameId: games.at(-1)?.gameId,
  };
}

/**
 * Corrects the stored streaks that differ from the count. Those that a game
 * changes meanwhile are left alone: that game stored the right ones.
 */
export async function recountStreaks(db: Db, apply: boolean) {
  const players = db.collection("DeathRollUserStats");
  const history = db.collection("DeathRollGameHistory");
  const summary = { players: 0, corrected: 0, changedMeanwhile: 0 };
  for (const player of await players.find({}).toArray()) {
    summary.players++;
    const { numbers } = await countFromHistory(history, player);
    if (!numbers) continue;
    // Null also finds a player for whom no streak was ever stored.
    const { _id, currentStreak = null, bestStreak = null } = player;
    if (
      currentStreak === numbers.currentStreak &&
      bestStreak === numbers.bestStreak
    ) {
      continue;
    }
    if (apply) {
      const { matchedCount } = await players.updateOne(
        { _id, currentStreak, bestStreak },
        {
          $set: {
            currentStreak: numbers.currentStreak,
            bestStreak: numbers.bestStreak,
          },
        },
      );
      if (matchedCount === 0) {
        summary.changedMeanwhile++;
        continue;
      }
    }
    summary.corrected++;
  }
  return summary;
}
