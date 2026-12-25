// ============================================================
// MemberRoutes — who is in a server, answered from memory
// ============================================================

import type { Request, Response } from "express";
import { asyncHandler } from "@rodrigo-barraza/utilities-library/express";
import { GatewayIntentBits } from "discord.js";

import DiscordWrapper, {
  hasGatewayIntent,
} from "#root/wrappers/DiscordWrapper.ts";
import config from "#root/config.ts";
import { formatMembersData } from "#root/routes/guild/MemberList.ts";
import type { TransformedGuildMembers } from "#root/routes/guild/MemberList.ts";

// ─── GET /guild/members ─────────────────────────────────────────
// Returns online/idle/dnd members for a guild, grouped by role.
// Optimizations:
// 1. Employs a Stale-While-Revalidate (SWR) pattern via an in-memory cache to return cached state immediately (0ms response).
// 2. Performs background cache refresh asynchronously so the HTTP request-response cycle is never blocked.
// 3. Avoids expensive guild.members.fetch gateway calls if the Discord.js internal cache is already populated.
// Query: ?guildId=...

interface CachedMembers {
  data: TransformedGuildMembers;
  timestamp: number;
}

const _membersCache = new Map<string, CachedMembers>();
const MEMBERS_CACHE_TTL_MS = 60 * 1000; // Cache duration: 1 minute

/**
 * Re-scrapes/fetches members from Discord gateway only if cache is sparse or unpopulated,
 * compiles the formatted result, and updates the in-memory SWR cache.
 */
async function refreshMembersCache(
  guildId: string,
): Promise<TransformedGuildMembers | null> {
  const client = DiscordWrapper.getClient("lupos");
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return null;

  try {
    // Only invoke heavy fetch call if local cache is dry or extremely small to avoid gateway overload.
    // Without the GuildMembers intent Discord sends no member list at all —
    // serve what the cache holds (members seen in messages, voice, etc.).
    if (
      guild.members.cache.size < 100 &&
      hasGatewayIntent(client, GatewayIntentBits.GuildMembers)
    ) {
      console.log(
        `[members-cache] Cache is small (${guild.members.cache.size}). Syncing from Discord API...`,
      );
      await guild.members.fetch({
        withPresences: hasGatewayIntent(
          client,
          GatewayIntentBits.GuildPresences,
        ),
      });
    }
  } catch (fetchErr: unknown) {
    console.warn(
      `[members-cache] guild.members.fetch failed: ${(fetchErr as Error).message}`,
    );
  }

  const data = formatMembersData(guild);
  _membersCache.set(guildId, {
    data,
    timestamp: Date.now(),
  });
  return data;
}

export const listMembers = asyncHandler(async (req: Request, res: Response) => {
  try {
    const guildId =
      (req.query.guildId as string) || config.GUILD_ID_CLOCK_CREW || "";
    const client = DiscordWrapper.getClient("lupos");
    const guild = client.guilds.cache.get(guildId);

    if (!guild) {
      return res.status(404).json({ error: "Guild not found" });
    }

    const now = Date.now();
    const cached = _membersCache.get(guildId);

    // Return immediately if cache is fresh (under 1 min)
    if (cached && now - cached.timestamp < MEMBERS_CACHE_TTL_MS) {
      return res.json(cached.data);
    }

    // If cache is stale, trigger asynchronous background refresh (SWR) and return stale immediately (0ms latency)
    if (cached) {
      refreshMembersCache(guildId).catch((err) =>
        console.error(
          `[guild/members] Background cache refresh failed: ${err.message}`,
        ),
      );
      return res.json(cached.data);
    }

    // No cache exists yet (cold start). Fetch and generate synchronously to seed cache
    console.log(
      `[guild/members] Cold start for ${guildId}. Seeding cache synchronously...`,
    );
    const data = await refreshMembersCache(guildId);
    return res.json(data);
  } catch (error: unknown) {
    console.error(
      "[guild/members] Error:",
      (error as Error).message,
      (error as Error).stack,
    );
    res.status(500).json({
      error: "Failed to fetch members",
      detail: (error as Error).message,
    });
  }
});
