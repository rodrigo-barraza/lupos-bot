// ============================================================
// BotRoutes — Lupos itself: mood, portrait, servers, figures
// ============================================================

import path from "path";
import { fileURLToPath } from "url";
import type { Request, Response } from "express";
import { asyncHandler } from "@rodrigo-barraza/utilities-library/express";
import type { Client, Guild } from "discord.js";
import type { Db } from "mongodb";

import DiscordWrapper from "#root/wrappers/DiscordWrapper.ts";
import config from "#root/config.ts";
import PrismService from "#root/services/PrismService.ts";
import {
  formatSomaticStats,
  offlineSomaticStats,
  formatEmotionDetail,
  formatSomaticLabels,
  type EmotionDetail,
  type SomaticStatLabels,
  type PrismSomaticSnapshot,
} from "#root/formatters/SomaticStatsFormatter.ts";
import {
  resolveAvatarState,
  AVATAR_KEYS,
} from "#root/formatters/AvatarStateFormatter.ts";
import { countArchivedMessages } from "#root/services/discord/MessageStats.ts";
import { readPresencePanels } from "#root/services/discord/PresencePanels.ts";
import { presenceNotice } from "#root/services/discord/PresenceVisibility.ts";

// ─── GET /bot/emotion-history ───────────────────────────────────
// Emotion/physical time series proxied from prism-service (the somatic
// engine samples one point per persist tick). Feeds the lupos-client
// mood-over-time chart. ?hours=24 (1 … 336).
export const emotionHistory = asyncHandler(
  async (req: Request, res: Response) => {
    try {
      const requestedHours = parseFloat(String(req.query.hours ?? "24"));
      const hours = Math.min(
        Math.max(Number.isFinite(requestedHours) ? requestedHours : 24, 1),
        336,
      );
      const history = await PrismService.getSomaticHistory(hours);
      res.json(history);
    } catch (error: unknown) {
      console.error(
        "[bot/emotion-history] Failed to fetch history:",
        (error as Error).message,
      );
      res.status(502).json({ error: "Emotion history unavailable" });
    }
  },
);

/**
 * Somatic Status — the REAL emotion/body state lives in
 * prism-service. Fetch the live snapshot and map it into the client
 * contract; fall back to a neutral, rested body if Prism is down so
 * the dashboard degrades gracefully instead of failing.
 */
async function readSomaticStatus() {
  const status = {
    somatic: offlineSomaticStats(),
    emotion: null as EmotionDetail | null,
    somaticLabels: null as SomaticStatLabels | null,
  };
  try {
    const snapshot =
      (await PrismService.getSomaticSnapshot()) as unknown as PrismSomaticSnapshot;
    if (snapshot?.emotion && snapshot?.hunger) {
      status.somatic = formatSomaticStats(snapshot);
      status.emotion = formatEmotionDetail(snapshot.emotion);
      status.somaticLabels = formatSomaticLabels(snapshot);
    }
  } catch (somaticErr: unknown) {
    console.warn(
      "[bot/stats] Live somatic snapshot unavailable, using local stub:",
      (somaticErr as Error).message,
    );
  }
  return status;
}

/** The members of the main server, or of every server when it is unknown. */
function countMembers(client: Client): number {
  const primaryGuildId =
    config.GUILD_ID_PRIMARY || config.GUILD_ID_CLOCK_CREW || "";
  const primaryGuild = client?.guilds?.cache?.get(primaryGuildId);
  let memberCount = 0;
  if (primaryGuild) {
    memberCount = primaryGuild.memberCount;
  } else if (client?.guilds?.cache) {
    for (const [, guild] of client.guilds.cache) {
      memberCount += guild.memberCount || 0;
    }
  }
  return memberCount;
}

/** The size of the archive and the server; zeros without a database. */
async function readDatabaseStats(client: Client, db: Db | null) {
  let database = {
    totalMessages: 0,
    totalUniqueUsers: 0,
  };

  if (db) {
    try {
      const memberCount = countMembers(client);
      database = {
        totalMessages: await countArchivedMessages(db.collection("Messages")),
        totalUniqueUsers: memberCount,
      };
    } catch (dbErr: unknown) {
      console.warn(
        "[bot/stats] Failed to fetch database metrics:",
        (dbErr as Error).message,
      );
    }
  }
  return database;
}

/** Compact Discord summary: ready, how many servers, how long up. */
function describeConnection(client: Client) {
  const uptimeMilliseconds = client?.uptime || 0;
  const uptimeHours = Math.floor(uptimeMilliseconds / 3_600_000);
  const uptimeMinutes = Math.floor((uptimeMilliseconds % 3_600_000) / 60_000);

  return {
    isReady: client?.isReady() || false,
    guilds: client?.guilds?.cache?.size || 0,
    uptime: `${uptimeHours}h ${uptimeMinutes}m`,
  };
}

// ─── GET /bot/stats ─────────────────────────────────────────────
// Returns live bot somatic status, database counts, and active server stats
export const botStats = asyncHandler(async (req: Request, res: Response) => {
  try {
    const client = DiscordWrapper.getClient("lupos");
    const MongoService = (await import("#root/services/MongoService.ts"))
      .default;
    const localMongo = MongoService.getClient("local");
    const db = localMongo ? localMongo.db("lupos") : null;

    const { somatic, emotion, somaticLabels } = await readSomaticStatus();

    // Which mood-set portrait Lupos should currently wear; the client
    // fetches the image itself via GET /bot/avatar/:key.
    const avatar = resolveAvatarState(somatic, emotion);

    const database = await readDatabaseStats(client, db);

    // Top games and active streamers — empty while Discord withholds
    // presence, which the notice says.
    const panels = await readPresencePanels(client, db);

    const discord = describeConnection(client);

    res.json({
      somatic,
      emotion,
      somaticLabels,
      avatar,
      database,
      ...panels,
      ...presenceNotice(client),
      discord,
    });
  } catch (error: unknown) {
    console.error(
      "[bot/stats] Error:",
      (error as Error).message,
      (error as Error).stack,
    );
    res.status(500).json({
      error: "Failed to fetch bot stats",
      detail: (error as Error).message,
    });
  }
});

// ─── GET /bot/avatar/:key ─────────────────────────────────────────
// Serves one mood-set portrait PNG (e.g. mood-love, state-wasted). The
// key is validated against the known portrait set, so no path input
// ever reaches the filesystem. Portraits are static art — cache hard;
// the client re-picks WHICH key to show from /bot/stats.avatar.
const MOOD_SET_DIRECTORY = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../images/mood-set",
);

export function botAvatar(req: Request, res: Response) {
  const key = String(req.params.key || "");
  if (!AVATAR_KEYS.has(key)) {
    res.status(404).json({ error: "Unknown avatar key" });
    return;
  }
  res.sendFile(
    path.join(MOOD_SET_DIRECTORY, `${key}.png`),
    { headers: { "Cache-Control": "public, max-age=86400, immutable" } },
    (error) => {
      if (error && !res.headersSent) {
        console.error(`[bot/avatar] Failed to serve ${key}:`, error.message);
        res.status(404).json({ error: "Avatar image missing" });
      }
    },
  );
}

// ─── GET /bot/guilds ──────────────────────────────────────────────
// Returns detailed information about every Discord server the bot is in.
export function listGuilds(req: Request, res: Response) {
  try {
    const client = DiscordWrapper.getClient("lupos");

    const guilds = client.guilds.cache.map((guild: Guild) => ({
      id: guild.id,
      name: guild.name,
      icon: guild.iconURL({ extension: "png", size: 128 }),
      // CDN image sizes must be a power of two (16–4096); 480 throws a
      // RangeError and took the whole endpoint down for guilds with banners.
      banner: guild.bannerURL({ extension: "png", size: 512 }),
      splash: guild.splashURL({ extension: "png", size: 512 }),
      memberCount: guild.memberCount,
      channelCount: guild.channels?.cache?.size || 0,
      emojiCount: guild.emojis?.cache?.size || 0,
      roleCount: guild.roles?.cache?.size || 0,
      boostCount: guild.premiumSubscriptionCount || 0,
      boostTier: guild.premiumTier || 0,
      ownerId: guild.ownerId,
      createdAt: guild.createdAt?.toISOString() || null,
      description: guild.description || null,
      vanityURLCode: guild.vanityURLCode || null,
      verified: guild.verified || false,
      partnered: guild.partnered || false,
    }));

    res.json({
      count: guilds.length,
      guilds,
    });
  } catch (error: unknown) {
    console.error("[bot/guilds] Error:", (error as Error).message);
    res.status(500).json({ error: "Failed to fetch guilds" });
  }
}
