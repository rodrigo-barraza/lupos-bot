// ============================================================
// PresencePanels — "live now" and "top games" for GET /bot/stats
// ============================================================
// PresenceTracker writes both collections from presence updates. While
// Discord withholds presence they stand still, so they are not shown:
// a months-old list is not who is live now.
// ============================================================

import { ActivityType } from "discord.js";
import type { Client } from "discord.js";
import type { Db } from "mongodb";
import config from "#root/config.ts";
import { presenceVisible } from "#root/services/discord/PresenceVisibility.ts";

/**
 * A stream is over when the presence says so. This only catches one whose
 * end was missed while the connection was down.
 */
const LONGEST_STREAM_MS = 12 * 60 * 60 * 1000;

export interface PresencePanels {
  /** `players`: how often the game was started. */
  topGames: { name: string; players: number }[];
  /** Names of the members streaming right now. */
  activeStreamers: string[];
}

async function readTopGames(db: Db): Promise<PresencePanels["topGames"]> {
  const games = await db
    .collection("GameActivity")
    .find({}, { projection: { _id: 0, name: 1, count: 1 } })
    .sort({ count: -1 })
    .limit(10)
    .toArray();
  return games.map((game) => ({
    name: (game.name as string) || "Unknown",
    players: (game.count as number) || 0,
  }));
}

async function readActiveStreamers(client: Client, db: Db): Promise<string[]> {
  const presences = client.guilds.cache.get(config.GUILD_ID_PRIMARY || "")
    ?.presences.cache;
  const streamers = await db
    .collection("ActiveStreamers")
    .find(
      {
        isStreaming: true,
        timestamp: { $gte: new Date(Date.now() - LONGEST_STREAM_MS) },
      },
      { projection: { _id: 0, userId: 1, userName: 1 } },
    )
    .toArray();
  return streamers
    .filter(({ userId }) =>
      presences
        ?.get(userId as string)
        ?.activities.some(({ type }) => type === ActivityType.Streaming),
    )
    .map(({ userName }) => (userName as string) || "")
    .filter((name) => name && name !== "Unknown");
}

async function orEmpty<T>(what: string, list: Promise<T[]>): Promise<T[]> {
  try {
    return await list;
  } catch (error: unknown) {
    console.warn(
      `[bot/stats] Failed to fetch ${what}:`,
      (error as Error).message,
    );
    return [];
  }
}

export async function readPresencePanels(
  client: Client,
  db: Db | null,
): Promise<PresencePanels> {
  if (!db || !presenceVisible(client)) {
    return { topGames: [], activeStreamers: [] };
  }
  const [topGames, activeStreamers] = await Promise.all([
    orEmpty("game activity", readTopGames(db)),
    orEmpty("active streamers", readActiveStreamers(client, db)),
  ]);
  return { topGames, activeStreamers };
}
