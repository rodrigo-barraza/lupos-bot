// ============================================================
// PresencePanels — "live now" and "top games" for GET /bot/stats
// ============================================================
// While Discord withholds presence nobody is seen starting a game or
// streaming, so both are empty: a months-old list is not who is live now.
// ============================================================

import { ActivityType } from "discord.js";
import type { Client } from "discord.js";
import type { Collection, Db } from "mongodb";
import config from "#root/config.ts";
import { presenceVisible } from "#root/services/discord/PresenceVisibility.ts";

export interface PresencePanels {
  /** `players`: how often the game was started since `topGamesSince`. */
  topGames: { name: string; players: number }[];
  /** When the first of these starts was counted; null when none was. */
  topGamesSince: Date | null;
  /** Names of the members streaming right now. */
  activeStreamers: string[];
}

const STARTED = { starts: { $gt: 0 } };

let ranking: Promise<unknown> | null = null;

/**
 * Tens of thousands of games have a name here, and few were ever started
 * since that is counted: the index holds those alone. Reading does not wait
 * for it.
 */
function ensureRanking(games: Collection): void {
  ranking ??= games
    .createIndex(
      { starts: -1, startsSince: 1 },
      { partialFilterExpression: STARTED },
    )
    .catch(() => {
      // The next read tries again.
      ranking = null;
    });
}

async function readTopGames(
  db: Db,
): Promise<Pick<PresencePanels, "topGames" | "topGamesSince">> {
  const collection = db.collection("GameActivity");
  ensureRanking(collection);
  const first = { _id: null, since: { $min: "$startsSince" } };
  const [games, [counted]] = await Promise.all([
    collection
      .find(STARTED, { projection: { _id: 0, name: 1, starts: 1 } })
      .sort({ starts: -1 })
      .limit(10)
      .toArray(),
    collection.aggregate([{ $match: STARTED }, { $group: first }]).toArray(),
  ]);
  return {
    topGames: games.map((game) => ({
      name: (game.name as string) || "Unknown",
      players: game.starts as number,
    })),
    topGamesSince: (counted?.since as Date | undefined) ?? null,
  };
}

/** Everyone whose presence shows a stream; the archive only knows names. */
async function readActiveStreamers(client: Client, db: Db): Promise<string[]> {
  const guild = client.guilds.cache.get(config.GUILD_ID_PRIMARY || "");
  const live = [...(guild?.presences.cache.values() ?? [])].filter(
    ({ activities }) =>
      activities.some(({ type }) => type === ActivityType.Streaming),
  );
  const strangers = live.filter(({ user }) => !user?.username);
  const recorded = await db
    .collection("ActiveStreamers")
    .find(
      { userId: { $in: strangers.map(({ userId }) => userId) } },
      { projection: { _id: 0, userId: 1, userName: 1 } },
    )
    .toArray();
  const names = new Map(
    recorded.map(({ userId, userName }) => [userId, userName as string]),
  );
  return live
    .map(({ user, userId }) => user?.username ?? names.get(userId))
    .filter((name) => name !== undefined);
}

async function orElse<T>(what: string, read: Promise<T>, other: T): Promise<T> {
  try {
    return await read;
  } catch (error: unknown) {
    console.warn(
      `[bot/stats] Failed to fetch ${what}:`,
      (error as Error).message,
    );
    return other;
  }
}

export async function readPresencePanels(
  client: Client,
  db: Db | null,
): Promise<PresencePanels> {
  const noGames = { topGames: [], topGamesSince: null };
  if (!db || !presenceVisible(client)) {
    return { ...noGames, activeStreamers: [] };
  }
  const [games, activeStreamers] = await Promise.all([
    orElse("game activity", readTopGames(db), noGames),
    orElse("active streamers", readActiveStreamers(client, db), []),
  ]);
  return { ...games, activeStreamers };
}
