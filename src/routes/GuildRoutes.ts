// ============================================================
// Lupos — Guild Data HTTP Routes
// ============================================================
// Exposes live Discord guild data (channels, members) via REST
// endpoints. Uses the Discord.js client's cache for real-time
// presence and member information.
// ============================================================

import path from "path";
import { fileURLToPath } from "url";
import { Router } from "express";
import type { Request, Response, NextFunction } from "express";
import { asyncHandler } from "@rodrigo-barraza/utilities-library/express";
import { COLLECTIONS } from "@rodrigo-barraza/utilities-library/taxonomy";
import { ChannelType, GatewayIntentBits } from "discord.js";
import type {
  GuildMember,
  GuildChannel,
  TextChannel,
  Role,
  User,
  Presence,
  Activity,
  MessageReaction,
  Guild,
} from "discord.js";
import type { Db } from "mongodb";

import DiscordWrapper, {
  hasGatewayIntent,
} from "#root/wrappers/DiscordWrapper.ts";
import config from "#root/config.ts";
import utilities from "#root/utilities.ts";
import DmCampaignService from "#root/services/DmCampaignService.ts";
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
import { COUNTED_MESSAGES } from "#root/constants/QueryFilters.ts";
import {
  getMongoDb,
  resolveLookback,
} from "#root/commands/utility/commandUtils.ts";
import type {
  DefaultPeriod,
  ResolvedPeriod,
} from "#root/commands/utility/commandUtils.ts";
import { positiveWholeNumber, readLookback } from "#root/routes/queryNumbers.ts";
import {
  DAYS,
  averagedHours,
  countByAuthor,
  countByChannel,
  countMentioners,
  countMessages,
  formatTimeBlock,
  readActivity,
  summariseActivity,
  summariseAuthors,
} from "#root/services/discord/MessageStats.ts";
import { readPresencePanels } from "#root/services/discord/PresencePanels.ts";
import { WordCounter } from "#root/utilities/WordCounter.ts";
import {
  luposGetGoldBalance,
  luposGiveGold,
  luposMugGold,
} from "#root/commands/utility/gold/luposAgentGold.ts";
import {
  ActionError,
  SCOPE_ERROR,
  fetchMember,
  isSnowflake,
  runAgentAction,
} from "#root/services/discord/AgentActionGuards.ts";
import type {
  ActionBody,
  ActionResponse,
} from "#root/services/discord/AgentActionGuards.ts";
import {
  computeVisibleChannels,
  scopeStatsToRequester,
} from "#root/services/discord/ChannelVisibility.ts";
import {
  checkReactScope,
  createPoll,
  createThread,
  setOwnNickname,
} from "#root/services/DiscordActionService.ts";
import RemindersService from "#root/services/RemindersService.ts";
import { channelRecap } from "#root/services/discord/ChannelRecap.ts";
import type { RecapQuery } from "#root/services/discord/ChannelRecap.ts";
import {
  presenceNotice,
  presenceVisible,
} from "#root/services/discord/PresenceVisibility.ts";

const router = Router();

/** Job status tracking interface. */
interface JobStatus {
  id: string;
  type: string;
  status: "running" | "completed" | "failed";
  startedAt: string;
  completedAt?: string;
  result: unknown;
  error: string | null;
  [key: string]: unknown;
}

/** Member data for the /guild/members endpoint. */
interface MemberData {
  id: string;
  displayName: string;
  username: string;
  avatarUrl: string | null;
  status: string;
  activity: string | null;
  isBot: boolean;
  roleColor: string | null;
  roleColors?: {
    primary: string;
    secondary: string | null;
    tertiary: string | null;
  };
  badges?: string[];
  roleTags?: { name: string; color: string | null; iconUrl: string | null }[];
}

/** Role group for the /guild/members endpoint. */
interface RoleGroup {
  id: string;
  name: string;
  color: string | null;
  position: number;
  members: MemberData[];
}

/** Hoisted and flat sections for transformed guild members. */
interface TransformedGuildMembers {
  guildId: string;
  guildName: string;
  totalOnline: number;
  totalMembers: number;
  roles: RoleGroup[];
  bots: MemberData[];
  presenceAvailable: boolean;
  presenceNote?: string;
}

/** Whether the bot is logged in; getClient throws before it is created. */
function isBotReady(): boolean {
  try {
    return DiscordWrapper.getClient("lupos").isReady();
  } catch {
    return false;
  }
}

/**
 * Middleware: reject requests if the Discord client isn't ready yet.
 * Prevents 500s from a missing client or an empty guild cache while the
 * bot starts. Every route below can count on the client.
 */
router.use((req: Request, res: Response, next: NextFunction) => {
  if (!isBotReady()) {
    res.set("Retry-After", "5");
    return res.status(503).json({ error: "Discord client is not ready yet" });
  }
  next();
});

/**
 * Build a Discord CDN avatar URL from a User or GuildMember.
 * Guild-specific avatars take precedence; falls back to the
 * default avatar when the user has no custom avatar.
 */
function buildAvatarUrl(user: User, member: GuildMember) {
  return (
    utilities.getDiscordAvatarUrl(
      user?.id,
      user?.avatar,
      128,
      member?.avatar && member.guild
        ? { guildId: member.guild.id, avatarHash: member.avatar }
        : null,
    ) ||
    user?.defaultAvatarURL ||
    null
  );
}

/**
 * Which channels an answer may name: for a requester (someone talking to
 * Lupos in Discord) only those they can read, without one all of them.
 * Null once the request has been refused.
 */
async function readableChannels(
  req: Request,
  res: Response,
  guild: Guild,
): Promise<((channelId: string) => boolean) | null> {
  const scope = await scopeStatsToRequester(
    guild,
    req.query.requesterUserId,
    undefined,
  );
  if (!scope.allowed) {
    res.status(scope.status).json({ error: scope.error });
    return null;
  }
  const filter = scope.channelFilter;
  if (filter === null || typeof filter === "string") return () => true;
  const readable = new Set(filter.$in);
  return (channelId) => readable.has(channelId);
}

// ─── GET /guild/channels ────────────────────────────────────────
// Returns text channels for a guild, sorted by position.
// Query: ?guildId=...&requesterUserId=... (lists only channels they can read)

router.get("/guild/channels", asyncHandler(async (req: Request, res: Response) => {
  try {
    const guildId =
      (req.query.guildId as string) || config.GUILD_ID_CLOCK_CREW || "";
    const client = DiscordWrapper.getClient("lupos");
    const guild = client.guilds.cache.get(guildId);

    if (!guild) {
      return res.status(404).json({ error: "Guild not found" });
    }
    const isReadable = await readableChannels(req, res, guild);
    if (!isReadable) return;

    const channels = guild.channels.cache
      .filter((ch) => ch.type === ChannelType.GuildText && isReadable(ch.id))
      .sort(
        (a, b) => (a as GuildChannel).position - (b as GuildChannel).position,
      )
      .map((ch) => ({
        id: ch.id,
        name: ch.name,
        topic: "topic" in ch ? (ch as TextChannel).topic || null : null,
        parentId: ch.parentId || null,
        parentName: ch.parent?.name || null,
        position: (ch as GuildChannel).position,
      }));

    res.json({
      guildId,
      guildName: guild.name,
      guildIcon: guild.iconURL({ extension: "png", size: 128 }),
      guildBanner: guild.bannerURL({ extension: "png", size: 512 }),
      guildSplash: guild.splashURL({ extension: "png", size: 512 }),
      channels,
    });
  } catch (error: unknown) {
    console.error("[guild/channels] Error:", (error as Error).message);
    res.status(500).json({ error: "Failed to fetch channels" });
  }
}));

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
 * Transforms, groups, and formats raw guild members data into hoist roles & flat sections.
 * Optimized to be a pure, high-performance CPU-bound operation.
 */
function formatMembersData(guild: Guild): TransformedGuildMembers {
  // ── Helper: pick a display-worthy activity from presence ─────
  function pickActivity(presence: Presence | null | undefined): string | null {
    if (!presence?.activities?.length) return null;
    const realActivity = presence.activities.find(
      (activity: Activity) => activity.type !== 4,
    );
    if (realActivity) return realActivity.name;
    const customStatus = presence.activities.find(
      (activity: Activity) => activity.type === 4,
    );
    return customStatus?.state || null;
  }

  // Collect online members (online, idle, dnd — not offline).
  const onlineMembers = guild.members.cache.filter(
    (member: GuildMember) =>
      member.presence &&
      member.presence.status &&
      member.presence.status !== "offline",
  );

  // Bots without presence are treated as online sidebar elements per Discord behavior
  const offlineBots = guild.members.cache.filter(
    (member: GuildMember) =>
      member.user.bot &&
      (!member.presence || member.presence.status === "offline"),
  );

  const roleMap = new Map<string, RoleGroup>();
  const ungrouped: MemberData[] = [];
  const ungroupedBots: MemberData[] = [];

  const allVisible = new Map<string, GuildMember>([
    ...onlineMembers,
    ...offlineBots,
  ]);

  for (const [, member] of allVisible) {
    try {
      let sortedRoles: Role[] = [];
      try {
        sortedRoles = [
          ...member.roles.cache
            .filter((r: Role) => r.id !== guild.id) // Exclude @everyone
            .sort((a: Role, b: Role) => b.position - a.position)
            .values(),
        ];
      } catch {
        /* roles cache unavailable */
      }

      const hoistedRole = sortedRoles.find((r: Role) => r.hoist);

      let roleColors: {
        primary: string;
        secondary: string | null;
        tertiary: string | null;
      } | null = null;
      try {
        const colorRole = member.roles.color;
        if (colorRole?.colors) {
          const { primaryColor, secondaryColor, tertiaryColor } =
            colorRole.colors;
          if (primaryColor) {
            roleColors = {
              primary: `#${primaryColor.toString(16).padStart(6, "0")}`,
              secondary: secondaryColor
                ? `#${secondaryColor.toString(16).padStart(6, "0")}`
                : null,
              tertiary: tertiaryColor
                ? `#${tertiaryColor.toString(16).padStart(6, "0")}`
                : null,
            };
          }
        }
      } catch {
        /* role colors unavailable */
      }

      const badges: string[] = [];
      try {
        const userFlags = member.user.flags?.bitfield;
        if (userFlags) {
          const BADGE_MAP: [number, string][] = [
            [1, "staff"],
            [2, "partner"],
            [4, "hypesquad"],
            [8, "bug_hunter_1"],
            [64, "hypesquad_bravery"],
            [128, "hypesquad_brilliance"],
            [256, "hypesquad_balance"],
            [512, "early_supporter"],
            [16384, "bug_hunter_2"],
            [65536, "verified_bot"],
            [131072, "verified_developer"],
            [262144, "certified_moderator"],
            [4194304, "active_developer"],
          ];
          for (const [bit, id] of BADGE_MAP) {
            if ((userFlags & bit) === bit) badges.push(id);
          }
        }
      } catch {
        /* user flags unavailable */
      }

      let roleTags: {
        name: string;
        color: string | null;
        iconUrl: string | null;
      }[] = [];
      try {
        roleTags = sortedRoles.slice(0, 3).map((r: Role) => ({
          name: r.name,
          color: r.hexColor && r.hexColor !== "#000000" ? r.hexColor : null,
          iconUrl: r.iconURL?.() || null,
        }));
      } catch {
        /* role tags unavailable */
      }

      const memberData: MemberData = {
        id: member.id,
        displayName: member.displayName,
        username: member.user.username,
        avatarUrl: buildAvatarUrl(member.user, member),
        status: member.presence?.status || "online",
        activity: pickActivity(member.presence),
        isBot: member.user.bot,
        roleColor:
          member.displayHexColor !== "#000000" ? member.displayHexColor : null,
        ...(roleColors?.secondary && { roleColors }),
        ...(badges.length > 0 && { badges }),
        ...(roleTags.length > 0 && { roleTags }),
      };

      if (hoistedRole) {
        if (!roleMap.has(hoistedRole.id)) {
          roleMap.set(hoistedRole.id, {
            id: hoistedRole.id,
            name: hoistedRole.name,
            color:
              hoistedRole.hexColor !== "#000000" ? hoistedRole.hexColor : null,
            position: hoistedRole.position,
            members: [],
          });
        }
        roleMap.get(hoistedRole.id)!.members.push(memberData);
      } else if (member.user.bot) {
        ungroupedBots.push(memberData);
      } else {
        ungrouped.push(memberData);
      }
    } catch (memberErr: unknown) {
      console.warn(
        `[guild/members] Skipping member ${member?.id}: ${(memberErr as Error).message}`,
      );
    }
  }

  const roles: RoleGroup[] = Array.from(roleMap.values())
    .sort((a, b) => b.position - a.position)
    .map((role) => ({
      ...role,
      members: role.members.sort((a, b) =>
        a.displayName.localeCompare(b.displayName),
      ),
    }));

  if (ungrouped.length > 0) {
    roles.push({
      id: "online",
      name: "Online",
      color: null,
      position: -1,
      members: ungrouped.sort((a, b) =>
        a.displayName.localeCompare(b.displayName),
      ),
    });
  }

  const bots = ungroupedBots.sort((a, b) =>
    a.displayName.localeCompare(b.displayName),
  );

  return {
    guildId: guild.id,
    guildName: guild.name,
    totalOnline: onlineMembers.size + offlineBots.size,
    totalMembers: guild.memberCount,
    roles,
    bots,
    // Without presence the list is only the bots: say so.
    ...presenceNotice(guild.client),
  };
}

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

router.get(
  "/guild/members",
  asyncHandler(async (req: Request, res: Response) => {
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
  }),
);

// ─── Background Job Status Tracker ──────────────────────────────
// Lightweight in-memory map for tracking async job progress.
// Jobs auto-expire after 1 hour to prevent memory leaks.
const _jobStatus = new Map<string, JobStatus>();
let _jobIdCounter = 0;
const JOB_TTL_MS = 60 * 60 * 1000; // 1 hour

function createJob(
  type: string,
  meta: Record<string, unknown> = {},
): JobStatus {
  const id = `${type}-${++_jobIdCounter}`;
  const job: JobStatus = {
    id,
    type,
    status: "running",
    startedAt: new Date().toISOString(),
    ...meta,
    result: null,
    error: null,
  };
  _jobStatus.set(id, job);
  // Auto-expire
  setTimeout(() => _jobStatus.delete(id), JOB_TTL_MS);
  return job;
}

function completeJob(id: string, result: unknown) {
  const job = _jobStatus.get(id);
  if (job) {
    job.status = "completed";
    job.completedAt = new Date().toISOString();
    job.result = result;
  }
}

function failJob(id: string, error: string) {
  const job = _jobStatus.get(id);
  if (job) {
    job.status = "failed";
    job.completedAt = new Date().toISOString();
    job.error = error;
  }
}

// ─── POST /guild/rescrape ───────────────────────────────────────
// Triggers a targeted rescrape of specific channels to refresh
// embed data and other message fields in MongoDB.
// Body: { guildId?, channelIds?: ["..."] (every channel and thread when
// left out), dateLimit?, forceUpdate? }

router.post(
  "/guild/rescrape",
  asyncHandler(async (req: Request, res: Response) => {
    try {
      const body = req.body ?? {};
      const guildId = body.guildId || config.GUILD_ID_CLOCK_CREW || "";
      const {
        channelIds,
        dateLimit = "2025-01-01",
        forceUpdate = false,
      } = body;

      if (
        channelIds !== undefined &&
        (!Array.isArray(channelIds) ||
          channelIds.length === 0 ||
          !channelIds.every((id: unknown) => typeof id === "string"))
      ) {
        return res.status(400).json({
          error: "channelIds must be a non-empty array of ids when given",
        });
      }
      if (
        typeof dateLimit !== "string" ||
        Number.isNaN(new Date(dateLimit).getTime())
      ) {
        return res.status(400).json({ error: "dateLimit is not a date" });
      }
      if (typeof forceUpdate !== "boolean") {
        return res.status(400).json({ error: "forceUpdate must be a boolean" });
      }
      if (!DiscordWrapper.getClient("lupos")?.guilds.cache.has(guildId)) {
        return res
          .status(404)
          .json({ error: `Lupos is not in guild ${guildId}` });
      }

      const client = DiscordWrapper.getClient("lupos");
      const MongoService = (await import("#root/services/MongoService.ts"))
        .default;
      const DiscordUtilityService = (
        await import("#root/services/DiscordUtilityService.ts")
      ).default;
      const localMongo = MongoService.getClient("local");
      if (!localMongo) {
        return res.status(500).json({ error: "Database not initialized" });
      }

      const job = createJob("rescrape", {
        guildId,
        channelIds,
        dateLimit,
        forceUpdate,
      });

      // Respond immediately with job ID for status polling
      res.json({
        ...job,
        message: `Rescraping ${channelIds ? `${channelIds.length} channel(s)` : "every channel and thread"} in the background${forceUpdate ? " (force update)" : ""}`,
        statusUrl: `/guild/rescrape/status?jobId=${job.id}`,
      });

      // Fire and forget
      DiscordUtilityService.fetchAndSaveAllServerMessages(
        client,
        localMongo,
        guildId,
        { channelIds, dateLimit, autoResume: false, forceUpdate },
      )
        .then((result: unknown) => {
          completeJob(job.id, result);
          console.log(
            `[guild/rescrape] Completed rescrape of ${channelIds ? `${channelIds.length} channel(s)` : "every channel and thread"}`,
          );
        })
        .catch((error: Error) => {
          failJob(job.id, error.message);
          console.error("[guild/rescrape] Error:", error.message);
        });
    } catch (error: unknown) {
      console.error(
        "[guild/rescrape] Error:",
        (error as Error).message,
        (error as Error).stack,
      );
      res.status(500).json({
        error: "Failed to start rescrape",
        detail: (error as Error).message,
      });
    }
  }),
);

// ─── DM Campaign (manual invite-DM mechanism) ───────────────────
// Slowly DMs Crusader Strike members who aren't in Whitemane with an
// invite. All endpoints are owner-triggered (x-api-key on POSTs via
// the global apiAuth middleware). See DmCampaignService for pacing,
// crash safety, and auto-pause behavior.

// Body (all optional): { inviteUrl, messageVariants: ["...{name}...{invite}..."] }
router.post(
  "/guild/dm-campaign/seed",
  asyncHandler(async (req: Request, res: Response) => {
    try {
      const { inviteUrl, messageVariants } = req.body ?? {};
      const result = await DmCampaignService.seedCampaign({
        inviteUrl,
        messageVariants,
      });
      res.json(result);
    } catch (error: unknown) {
      console.error(
        "[guild/dm-campaign/seed] Error:",
        (error as Error).message,
      );
      res.status(500).json({
        error: "Failed to seed DM campaign",
        detail: (error as Error).message,
      });
    }
  }),
);

router.post(
  "/guild/dm-campaign/start",
  asyncHandler(async (_req: Request, res: Response) => {
    try {
      const result = await DmCampaignService.startCampaign();
      res.json(result);
    } catch (error: unknown) {
      console.error(
        "[guild/dm-campaign/start] Error:",
        (error as Error).message,
      );
      res.status(400).json({
        error: "Failed to start DM campaign",
        detail: (error as Error).message,
      });
    }
  }),
);

router.post(
  "/guild/dm-campaign/pause",
  asyncHandler(async (req: Request, res: Response) => {
    try {
      const reason =
        typeof req.body?.reason === "string" ? req.body.reason : "manual";
      const result = await DmCampaignService.pauseCampaign(reason);
      res.json(result);
    } catch (error: unknown) {
      console.error(
        "[guild/dm-campaign/pause] Error:",
        (error as Error).message,
      );
      res.status(500).json({
        error: "Failed to pause DM campaign",
        detail: (error as Error).message,
      });
    }
  }),
);

router.get(
  "/guild/dm-campaign/status",
  asyncHandler(async (_req: Request, res: Response) => {
    try {
      res.json(await DmCampaignService.getStatus());
    } catch (error: unknown) {
      console.error(
        "[guild/dm-campaign/status] Error:",
        (error as Error).message,
      );
      res.status(500).json({
        error: "Failed to get DM campaign status",
        detail: (error as Error).message,
      });
    }
  }),
);

// ─── GET /guild/rescrape/status ─────────────────────────────────
router.get("/guild/rescrape/status", (req: Request, res: Response) => {
  const { jobId } = req.query;
  if (!jobId) {
    // Return all rescrape jobs
    const jobs = [..._jobStatus.values()].filter(
      (j: JobStatus) => j.type === "rescrape",
    );
    return res.json({ jobs });
  }
  const job = _jobStatus.get(jobId as string);
  if (!job)
    return res.status(404).json({ error: "Job not found (may have expired)" });
  res.json(job);
});

// ─── POST /guild/backfill-media ─────────────────────────────────
// Triggers media archival backfill for messages with expired Discord
// CDN URLs. Downloads fresh media from Discord and stores permanently
// in MinIO, then updates MongoDB documents with the MinIO URLs.
// Body: { guildId?, channelId?, forceRetry? }

router.post(
  "/guild/backfill-media",
  asyncHandler(async (req: Request, res: Response) => {
    try {
      const guildId = req.body.guildId || config.GUILD_ID_PRIMARY || "";
      const { channelId, forceRetry = false } = req.body;

      const client = DiscordWrapper.getClient("lupos");
      const MongoService = (await import("#root/services/MongoService.ts"))
        .default;
      const DiscordUtilityService = (
        await import("#root/services/DiscordUtilityService.ts")
      ).default;
      const localMongo = MongoService.getClient("local");
      if (!localMongo) {
        return res.status(500).json({ error: "Database not initialized" });
      }

      const job = createJob("backfill-media", {
        guildId,
        channelId: channelId || "all",
        forceRetry,
      });

      // Respond immediately with job ID for status polling
      res.json({
        ...job,
        message: `Media backfill started${channelId ? ` for channel ${channelId}` : ""} (forceRetry: ${forceRetry})`,
        statusUrl: `/guild/backfill-media/status?jobId=${job.id}`,
      });

      // Fire and forget
      DiscordUtilityService.backfillMediaArchive(client, localMongo, {
        guildId,
        channelId: channelId || undefined,
        forceRetry,
      })
        .then(
          (result: { processed: number; archived: number; errors: number }) => {
            completeJob(job.id, result);
            console.log(
              `[guild/backfill-media] Completed — processed: ${result.processed}, archived: ${result.archived}, errors: ${result.errors}`,
            );
          },
        )
        .catch((error: Error) => {
          failJob(job.id, error.message);
          console.error("[guild/backfill-media] Error:", error.message);
        });
    } catch (error: unknown) {
      console.error(
        "[guild/backfill-media] Error:",
        (error as Error).message,
        (error as Error).stack,
      );
      res.status(500).json({
        error: "Failed to start media backfill",
        detail: (error as Error).message,
      });
    }
  }),
);

// ─── GET /guild/backfill-media/status ───────────────────────────
router.get("/guild/backfill-media/status", (req: Request, res: Response) => {
  const { jobId } = req.query;
  if (!jobId) {
    // Return all backfill-media jobs
    const jobs = [..._jobStatus.values()].filter(
      (j: JobStatus) => j.type === "backfill-media",
    );
    return res.json({ jobs });
  }
  const job = _jobStatus.get(jobId as string);
  if (!job)
    return res.status(404).json({ error: "Job not found (may have expired)" });
  res.json(job);
});

// ─── GET /guild/emojis ──────────────────────────────────────────
// Returns all custom emojis for a guild (for the emoji picker).
// Query: ?guildId=...

router.get("/guild/emojis", (req: Request, res: Response) => {
  try {
    const guildId =
      (req.query.guildId as string) || config.GUILD_ID_CLOCK_CREW || "";
    const client = DiscordWrapper.getClient("lupos");
    const guild = client.guilds.cache.get(guildId);

    if (!guild) {
      return res.status(404).json({ error: "Guild not found" });
    }

    const emojis: {
      id: string;
      name: string | null;
      animated: boolean;
      url: string;
    }[] = [];
    for (const [, emoji] of guild.emojis.cache) {
      if (!emoji.id) continue;
      try {
        emojis.push({
          id: emoji.id,
          name: emoji.name,
          animated: emoji.animated || false,
          url: emoji.imageURL({
            extension: emoji.animated ? "gif" : "webp",
            size: 64,
          }),
        });
      } catch (emojiErr: unknown) {
        console.warn(
          `[guild/emojis] Skipping emoji ${emoji.id} (${emoji.name}): ${(emojiErr as Error).message}`,
        );
      }
    }

    res.json({
      guildId,
      guildName: guild.name,
      emojis,
    });
  } catch (error: unknown) {
    console.error(
      "[guild/emojis] Error:",
      (error as Error).message,
      (error as Error).stack,
    );
    res.status(500).json({
      error: "Failed to fetch emojis",
      detail: (error as Error).message,
    });
  }
});

// ─── POST /guild/react ──────────────────────────────────────────
// Adds an emoji reaction to a message via the Lupos bot account.
// Body: { guildId?, channelId, messageId, emoji, requesterUserId?, scopeGuildId? }
// emoji is either a Unicode string ("👍") or "name:id" for custom.
// scopeGuildId (the conversation's guild, from tools-service) confines
// the target channel to that guild; requesterUserId must be able to see
// the channel.
//
// Returns:
//   200 { success: true }
//   403 { ok: false, error }   (outside the conversation's guild / hidden channel)
//   409 { alreadyReacted: true }
//   429 { error: "Rate limited" }

const _reactCooldowns = new Map<string, number>(); // guildId → last timestamp

router.post(
  "/guild/react",
  asyncHandler(async (req: Request, res: Response) => {
    try {
      const { channelId, messageId, emoji } = req.body;

      if (!channelId || !messageId || !emoji) {
        return res
          .status(400)
          .json({ error: "channelId, messageId, and emoji are required" });
      }

      // ── Scope: checked before the cooldown, so a refusal spends none ─
      let guildId: string;
      try {
        guildId =
          (await checkReactScope(
            DiscordWrapper.getClient("lupos"),
            req.body,
            config.GUILD_ID_CLOCK_CREW,
          )) ?? "";
      } catch (scopeError: unknown) {
        if (scopeError instanceof ActionError) {
          return res
            .status(scopeError.status)
            .json({ ok: false, error: scopeError.message });
        }
        throw scopeError;
      }

      // ── Rate limit: 1 reaction per 2s per guild ─────────────────
      const now = Date.now();
      const lastReact = _reactCooldowns.get(guildId) || 0;
      if (now - lastReact < 2000) {
        return res.status(429).json({
          error: "Rate limited",
          retryAfterMs: 2000 - (now - lastReact),
        });
      }
      _reactCooldowns.set(guildId, now);

      const client = DiscordWrapper.getClient("lupos");
      const guild = client.guilds.cache.get(guildId);
      if (!guild) {
        return res.status(404).json({ error: "Guild not found" });
      }

      const channel = guild.channels.cache.get(channelId) as
        | TextChannel
        | undefined;
      if (!channel) {
        return res.status(404).json({ error: "Channel not found" });
      }

      // Fetch the message
      let message;
      try {
        message = await channel.messages.fetch(messageId);
      } catch {
        return res.status(404).json({ error: "Message not found" });
      }

      // ── Resolve the emoji identifier ────────────────────────────
      // Custom emoji comes as "name:id" → we need to check if the
      // bot already reacted with it, then call message.react().
      const isCustom = /^\w+:\d+$/.test(emoji);
      const reactionIdentifier = isCustom ? emoji : emoji;

      // ── Check if bot already reacted with this emoji ────────────
      const botId = client.user!.id;
      const existingReaction = message.reactions.cache.find(
        (r: MessageReaction) => {
          if (isCustom) {
            return r.emoji.id === emoji.split(":")[1];
          }
          return r.emoji.name === emoji && !r.emoji.id;
        },
      );

      if (existingReaction) {
        const users = await existingReaction.users.fetch();
        if (users.has(botId)) {
          return res.status(409).json({ alreadyReacted: true });
        }
      }

      // ── React ───────────────────────────────────────────────────
      await message.react(reactionIdentifier);

      // ── Sync reactions to MongoDB ───────────────────────────────
      // Re-fetch the message to get the updated reaction cache,
      // then write the fresh reaction data to the stored document.
      // This keeps the SSE stream (which reads from MongoDB) in sync.
      try {
        const freshMessage = await channel.messages.fetch(messageId);
        const MongoService = (await import("#root/services/MongoService.ts"))
          .default;
        const localMongo = MongoService.getClient("local");
        if (!localMongo)
          throw new Error("MongoService: local client not initialized");
        const db = localMongo.db("lupos");
        const collection = db.collection("Messages");

        const transformedReactions = freshMessage.reactions.cache.map(
          (r: MessageReaction) => ({
            count: r.count,
            countDetails: {
              burst: r.countDetails?.burst || 0,
              normal: r.countDetails?.normal || 0,
            },
            emoji: {
              animated: r.emoji.animated || false,
              id: r.emoji.id || null,
              name: r.emoji.name || null,
            },
          }),
        );

        await collection.updateOne(
          { id: messageId },
          { $set: { reactions: transformedReactions } },
        );
      } catch (syncErr: unknown) {
        // Non-critical — the reaction was added on Discord, MongoDB sync can lag
        console.warn(
          "[guild/react] MongoDB sync failed:",
          (syncErr as Error).message,
        );
      }

      res.json({ success: true });
    } catch (error: unknown) {
      console.error(
        "[guild/react] Error:",
        (error as Error).message,
        (error as Error).stack,
      );
      res
        .status(500)
        .json({ error: "Failed to react", detail: (error as Error).message });
    }
  }),
);

// ─── GET /guild/visible-channels ────────────────────────────────
// The channels a member can read (ViewChannel + ReadMessageHistory),
// or with no userId what @everyone can read, plus the cached threads
// under them. tools-service limits archive-backed results to these.
// Query: ?guildId=...&userId=...
//
// Returns: { guildId, userId|null, channelIds: [...], threadIds: [...] }
router.get(
  "/guild/visible-channels",
  asyncHandler(async (req: Request, res: Response) => {
    const guildId = req.query.guildId;
    const userId = req.query.userId || null;
    if (!isSnowflake(guildId)) {
      return res.status(400).json({ error: "guildId must be a Discord id" });
    }
    if (userId !== null && !isSnowflake(userId)) {
      return res.status(400).json({ error: "userId must be a Discord id" });
    }
    const scopeGuildId = req.query.scopeGuildId;
    if (scopeGuildId && scopeGuildId !== guildId) {
      return res.status(403).json({ error: SCOPE_ERROR });
    }

    const client = DiscordWrapper.getClient("lupos");
    const guild = client.guilds.cache.get(guildId);
    if (!guild) {
      return res.status(404).json({ error: "Guild not found" });
    }
    const member = userId ? await fetchMember(guild, userId) : null;
    if (userId && !member) {
      return res.status(404).json({ error: "Member not found in this guild" });
    }

    const { channelIds, threadIds } = computeVisibleChannels(guild, member);
    res.json({ guildId, userId, channelIds, threadIds });
  }),
);

// ─── GET /guild/channel-recap ───────────────────────────────────
// "What did I miss?" — a channel's recent messages, read live, for the
// catch_up_discord_channel tool. Only a channel the requester can read.
// Query: ?guildId&channelId&requesterUserId&hours?&sinceMyLastMessage?
//        &scopeGuildId?
// Returns: { channel, from, to, sinceYourLastMessage?, count, truncated,
//            messages: [{ id, time, author, content, replyTo?, url, … }] }
router.get(
  "/guild/channel-recap",
  asyncHandler(async (req: Request, res: Response) => {
    const { status, body } = await channelRecap(
      DiscordWrapper.getClient("lupos"),
      req.query as unknown as RecapQuery,
    );
    res.status(status).json(body);
  }),
);

// ============================================================
// Agent actions — polls, threads, reminders, nickname
// ============================================================
// Consumed by tools-service's Discord action tools
// (create_discord_poll, create_discord_thread,
// schedule/list/cancel_discord_reminder, set_discord_nickname). Bodies
// carry the conversation's trusted context — guildId, channelId,
// requesterUserId, scopeGuildId — never the model's choice of place.
// Every check lives in DiscordActionService / RemindersService /
// AgentActionGuards; these routes are thin adapters.
//
// Returns: 200 { ok: true, ... } | 4xx/5xx { ok: false, error }

function sendAction(res: Response, { status, body }: ActionResponse) {
  res.status(status).json(body);
}

function actionBody(req: Request): ActionBody {
  return (req.body ?? {}) as ActionBody;
}

// ─── POST /guild/poll ───────────────────────────────────────────
// Body: { guildId, channelId, requesterUserId, scopeGuildId,
//         question, answers[], durationHours?, allowMultiselect? }
// → { ok, messageId, url }
router.post(
  "/guild/poll",
  asyncHandler(async (req: Request, res: Response) => {
    const client = DiscordWrapper.getClient("lupos");
    sendAction(
      res,
      await runAgentAction("guild/poll", () =>
        createPoll(client, actionBody(req)),
      ),
    );
  }),
);

// ─── POST /guild/thread ─────────────────────────────────────────
// Body: { guildId, channelId, requesterUserId, scopeGuildId,
//         name, messageId?, autoArchiveMinutes? }
// → { ok, threadId, url }
router.post(
  "/guild/thread",
  asyncHandler(async (req: Request, res: Response) => {
    const client = DiscordWrapper.getClient("lupos");
    sendAction(
      res,
      await runAgentAction("guild/thread", () =>
        createThread(client, actionBody(req)),
      ),
    );
  }),
);

// ─── POST /guild/reminders ──────────────────────────────────────
// Body: { guildId, channelId, requesterUserId, scopeGuildId,
//         text, delayMinutes? | dueAt?, pingUserId? }
// → { ok, reminder: { id, dueAt, text, channelId, pingUserId, setByUserId } }
router.post(
  "/guild/reminders",
  asyncHandler(async (req: Request, res: Response) => {
    const client = DiscordWrapper.getClient("lupos");
    sendAction(
      res,
      await runAgentAction("guild/reminders", () =>
        RemindersService.createReminder(client, actionBody(req)),
      ),
    );
  }),
);

// ─── GET /guild/reminders ───────────────────────────────────────
// Query: ?guildId=...&requesterUserId=...
// → { ok, reminders: [{ id, dueAt, text, channelId, pingUserId, setByUserId }] }
//   (pending ones the requester set or that ping them, soonest first)
router.get(
  "/guild/reminders",
  asyncHandler(async (req: Request, res: Response) => {
    sendAction(
      res,
      await runAgentAction("guild/reminders:list", () =>
        RemindersService.listReminders(req.query as ActionBody),
      ),
    );
  }),
);

// ─── POST /guild/reminders/cancel ───────────────────────────────
// Body: { guildId, requesterUserId, scopeGuildId, reminderId }
// → { ok, reminder: { id, dueAt, text, channelId, pingUserId, setByUserId, status } }
router.post(
  "/guild/reminders/cancel",
  asyncHandler(async (req: Request, res: Response) => {
    sendAction(
      res,
      await runAgentAction("guild/reminders:cancel", () =>
        RemindersService.cancelReminder(actionBody(req)),
      ),
    );
  }),
);

// ─── POST /guild/nickname ───────────────────────────────────────
// Body: { guildId, channelId, requesterUserId, scopeGuildId, nickname }
// ("" resets) → { ok, nickname }
router.post(
  "/guild/nickname",
  asyncHandler(async (req: Request, res: Response) => {
    const client = DiscordWrapper.getClient("lupos");
    sendAction(
      res,
      await runAgentAction("guild/nickname", () =>
        setOwnNickname(client, actionBody(req)),
      ),
    );
  }),
);

// ─── GET /bot/emotion-history ───────────────────────────────────
// Emotion/physical time series proxied from prism-service (the somatic
// engine samples one point per persist tick). Feeds the lupos-client
// mood-over-time chart. ?hours=24 (1 … 336).
router.get(
  "/bot/emotion-history",
  asyncHandler(async (req: Request, res: Response) => {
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
  }),
);

/** Messages in the archive that are not deleted, from counts Mongo keeps. */
async function countArchivedMessages(db: Db): Promise<number> {
  const messages = db.collection("Messages");
  const [archived, deleted] = await Promise.all([
    messages.estimatedDocumentCount(),
    messages.countDocuments({ isDeleted: true }),
  ]).catch(() => [0, 0]);
  return Math.max(0, archived - deleted);
}

// ─── GET /bot/stats ─────────────────────────────────────────────
// Returns live bot somatic status, database counts, and active server stats
router.get(
  "/bot/stats",
  asyncHandler(async (req: Request, res: Response) => {
    try {
      const client = DiscordWrapper.getClient("lupos");
      const MongoService = (await import("#root/services/MongoService.ts"))
        .default;
      const localMongo = MongoService.getClient("local");
      const db = localMongo ? localMongo.db("lupos") : null;

      // 1. Somatic Status — the REAL emotion/body state lives in
      // prism-service. Fetch the live snapshot and map it into the client
      // contract; fall back to a neutral, rested body if Prism is down so
      // the dashboard degrades gracefully instead of failing.
      let somatic = offlineSomaticStats();
      let emotion: EmotionDetail | null = null;
      let somaticLabels: SomaticStatLabels | null = null;
      try {
        const snapshot =
          (await PrismService.getSomaticSnapshot()) as unknown as PrismSomaticSnapshot;
        if (snapshot?.emotion && snapshot?.hunger) {
          somatic = formatSomaticStats(snapshot);
          emotion = formatEmotionDetail(snapshot.emotion);
          somaticLabels = formatSomaticLabels(snapshot);
        }
      } catch (somaticErr: unknown) {
        console.warn(
          "[bot/stats] Live somatic snapshot unavailable, using local stub:",
          (somaticErr as Error).message,
        );
      }

      // Which mood-set portrait Lupos should currently wear; the client
      // fetches the image itself via GET /bot/avatar/:key.
      const avatar = resolveAvatarState(somatic, emotion);

      // 2. Database Stats
      let database = {
        totalMessages: 0,
        totalUniqueUsers: 0,
      };

      if (db) {
        try {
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

          database = {
            totalMessages: await countArchivedMessages(db),
            totalUniqueUsers: memberCount,
          };
        } catch (dbErr: unknown) {
          console.warn(
            "[bot/stats] Failed to fetch database metrics:",
            (dbErr as Error).message,
          );
        }
      }

      // 3. Top games and active streamers — empty while Discord withholds
      // presence, which the notice says.
      const panels = await readPresencePanels(client, db);

      // 4. Compact Discord summary
      const uptimeMilliseconds = client?.uptime || 0;
      const uptimeHours = Math.floor(uptimeMilliseconds / 3_600_000);
      const uptimeMinutes = Math.floor(
        (uptimeMilliseconds % 3_600_000) / 60_000,
      );

      const discord = {
        isReady: client?.isReady() || false,
        guilds: client?.guilds?.cache?.size || 0,
        uptime: `${uptimeHours}h ${uptimeMinutes}m`,
      };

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
  }),
);

// ─── GET /bot/avatar/:key ─────────────────────────────────────────
// Serves one mood-set portrait PNG (e.g. mood-love, state-wasted). The
// key is validated against the known portrait set, so no path input
// ever reaches the filesystem. Portraits are static art — cache hard;
// the client re-picks WHICH key to show from /bot/stats.avatar.
const MOOD_SET_DIRECTORY = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../images/mood-set",
);

router.get("/bot/avatar/:key", (req: Request, res: Response) => {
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
});

// ─── GET /bot/guilds ──────────────────────────────────────────────
// Returns detailed information about every Discord server the bot is in.
router.get("/bot/guilds", (req: Request, res: Response) => {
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
});

/** Starts of the last 24 clock hours, oldest first; the last is running. */
function lastDayHours(now: Date): Date[] {
  const current = new Date(now);
  current.setMinutes(0, 0, 0);
  return Array.from(
    { length: 24 },
    (_, index) => new Date(current.getTime() - (23 - index) * 60 * 60 * 1000),
  );
}

// ─── GET /bot/activity ────────────────────────────────────────────
// Returns hourly activity metrics for the last 24 clock hours, the
// running one included. Aggregates: messages replied, image generations,
// image captions, transcriptions, unique users (Discord accounts Lupos
// replied to), and total interactions — bucketed by hour.
router.get(
  "/bot/activity",
  asyncHandler(async (req: Request, res: Response) => {
    try {
      const MongoService = (await import("#root/services/MongoService.ts"))
        .default;
      const localMongo = MongoService.getClient("local");
      if (!localMongo) {
        return res.status(500).json({ error: "Database not initialized" });
      }

      const db = localMongo.db("lupos");
      const prismDb = localMongo.db("prism");
      const hourStarts = lastDayHours(new Date());
      const [since] = hourStarts;

      // MetricsMessageGeneration uses MongoDB ObjectId for timestamps
      // (no explicit createdAt field), so we filter by _id >= ObjectId(since)
      const { ObjectId } = await import("mongodb");
      const cutoffObjectId = ObjectId.createFromTime(since.getTime() / 1000);

      // 1. Message reply activity + unique users per hour (MetricsMessageGeneration)
      const messageActivity = (await db
        .collection("MetricsMessageGeneration")
        .aggregate([
          { $match: { _id: { $gte: cutoffObjectId } } },
          {
            $group: {
              _id: {
                $dateToString: {
                  format: "%Y-%m-%dT%H:00:00",
                  date: { $toDate: "$_id" },
                },
              },
              count: { $sum: 1 },
              uniqueUserIds: { $addToSet: "$userId" },
            },
          },
        ])
        .toArray()) as unknown as {
        _id: string;
        count: number;
        uniqueUserIds: string[];
      }[];

      // 2. Audio transcription activity
      const transcriptionActivity = (await db
        .collection("AudioTranscriptions")
        .aggregate([
          { $match: { createdAt: { $gte: since } } },
          {
            $group: {
              _id: {
                $dateToString: {
                  format: "%Y-%m-%dT%H:00:00",
                  date: "$createdAt",
                },
              },
              count: { $sum: 1 },
            },
          },
          { $sort: { _id: 1 } },
        ])
        .toArray()) as unknown as { _id: string; count: number }[];

      // 3. Image caption activity (ImageCaptions collection)
      const imageCaptionActivity = (await db
        .collection("ImageCaptions")
        .aggregate([
          { $match: { createdAt: { $gte: since } } },
          {
            $group: {
              _id: {
                $dateToString: {
                  format: "%Y-%m-%dT%H:00:00",
                  date: "$createdAt",
                },
              },
              count: { $sum: 1 },
            },
          },
          { $sort: { _id: 1 } },
        ])
        .toArray()) as unknown as { _id: string; count: number }[];

      // 4. Image generation activity (Prism requests for lupos)
      const imageGenActivity = (await prismDb
        .collection(COLLECTIONS.requests)
        .aggregate([
          {
            $match: {
              project: "lupos",
              "modalities.imageOut": true,
              success: true,
              timestamp: { $gte: since.toISOString() },
            },
          },
          {
            $group: {
              _id: {
                $dateToString: {
                  format: "%Y-%m-%dT%H:00:00",
                  date: { $dateFromString: { dateString: "$timestamp" } },
                },
              },
              count: { $sum: 1 },
            },
          },
          { $sort: { _id: 1 } },
        ])
        .toArray()) as unknown as { _id: string; count: number }[];

      // ── Build 24-hour timeline buckets ──────────────────────────
      const hours = hourStarts.map(
        (hourStart) => hourStart.toISOString().slice(0, 13) + ":00:00",
      );

      // ── Transform aggregation results into fast lookup Maps ─────
      const messageMap = new Map<string, number>(
        messageActivity.map((r: { _id: string; count: number }) => [
          r._id,
          r.count,
        ]),
      );
      const transcriptionMap = new Map<string, number>(
        transcriptionActivity.map((r: { _id: string; count: number }) => [
          r._id,
          r.count,
        ]),
      );
      const imageCaptionMap = new Map<string, number>(
        imageCaptionActivity.map((r: { _id: string; count: number }) => [
          r._id,
          r.count,
        ]),
      );
      const imageGenMap = new Map<string, number>(
        imageGenActivity.map((r: { _id: string; count: number }) => [
          r._id,
          r.count,
        ]),
      );

      const accountsByHour = new Map<string, string[]>(
        messageActivity.map((r) => [r._id, r.uniqueUserIds.filter(Boolean)]),
      );
      const accountsAt = (hour: string) => accountsByHour.get(hour) ?? [];

      const timeline = hours.map((hour: string) => ({
        hour,
        messages: messageMap.get(hour) || 0,
        transcriptions: transcriptionMap.get(hour) || 0,
        imageCaptions: imageCaptionMap.get(hour) || 0,
        imageGenerations: imageGenMap.get(hour) || 0,
        uniqueUsers: accountsAt(hour).length,
        total:
          (messageMap.get(hour) || 0) +
          (transcriptionMap.get(hour) || 0) +
          (imageCaptionMap.get(hour) || 0) +
          (imageGenMap.get(hour) || 0),
      }));

      // Summary totals
      const totals = {
        messages: timeline.reduce((sum, h) => sum + h.messages, 0),
        transcriptions: timeline.reduce((sum, h) => sum + h.transcriptions, 0),
        imageCaptions: timeline.reduce((sum, h) => sum + h.imageCaptions, 0),
        imageGenerations: timeline.reduce(
          (sum, h) => sum + h.imageGenerations,
          0,
        ),
        uniqueUsers: new Set(hours.flatMap(accountsAt)).size,
        total: timeline.reduce((sum, h) => sum + h.total, 0),
      };

      res.json({ timeline, totals });
    } catch (error: unknown) {
      console.error(
        "[bot/activity] Error:",
        (error as Error).message,
        (error as Error).stack,
      );
      res.status(500).json({
        error: "Failed to fetch activity metrics",
        detail: (error as Error).message,
      });
    }
  }),
);

/** The guild, window and archive condition a stats request asks for. */
interface StatsRequest {
  guild: Guild;
  period: ResolvedPeriod;
  /** The messages to count: in that guild and window, in readable channels. */
  match: Record<string, unknown>;
}

/**
 * Reads ?guildId&years&months&days&channelId&requesterUserId, the same way
 * for every stats route. With a requester, only channels they can read are
 * counted (tools-service cannot filter an aggregate after the fact). Null
 * once the request has been refused.
 */
async function readStatsRequest(
  req: Request,
  res: Response,
  defaultPeriod?: DefaultPeriod,
): Promise<StatsRequest | null> {
  const guildId =
    (req.query.guildId as string) || config.GUILD_ID_CLOCK_CREW || "";
  const guild = DiscordWrapper.getClient("lupos").guilds.cache.get(guildId);
  if (!guild) {
    res.status(404).json({ error: "Guild not found" });
    return null;
  }
  const channelScope = await scopeStatsToRequester(
    guild,
    req.query.requesterUserId,
    req.query.channelId as string | undefined,
  );
  if (!channelScope.allowed) {
    res.status(channelScope.status).json({ error: channelScope.error });
    return null;
  }
  const { channelFilter } = channelScope;
  const lookback = readLookback(req.query);
  const period = resolveLookback(lookback, guild, defaultPeriod);
  const match = {
    ...COUNTED_MESSAGES,
    guildId,
    createdTimestamp: { $gte: period.unixStartDate },
    ...(channelFilter && { channelId: channelFilter }),
  };
  return { guild, period, match };
}

// ─── GET /guild/heatmap ──────────────────────────────────────────
// Returns activity heatmap by day/hour for a user.
// Query: ?guildId=...&userId=...&channelId=...&years=...&months=...&days=...
//        &requesterUserId=... (counts only channels the requester can read)
// `actualDays` is what averagePerHour is taken over (see averagedHours).
router.get(
  "/guild/heatmap",
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.query.userId as string;
    if (!userId) {
      return res.status(400).json({ error: "userId is required" });
    }
    const request = await readStatsRequest(req, res);
    if (!request) return;
    const { guild, period, match } = request;

    try {
      const cells = await readActivity(getMongoDb().collection("Messages"), {
        ...match,
        "author.id": userId,
      });
      const activity = summariseActivity(cells);
      const member = await fetchMember(guild, userId);
      const hours = averagedHours(
        period,
        member?.joinedTimestamp,
        activity.firstTimestamp,
      );
      const actualDays = Math.max(1, Math.round(hours / 24));

      if (activity.totalMessages === 0) {
        return res.json({
          totalMessages: 0,
          actualDays,
          hourlyMessages: [],
          monthlyMessages: [],
          heatmapData: [],
        });
      }

      const { totalMessages, peak, mostActiveDay } = activity;
      res.json({
        totalMessages,
        actualDays,
        averagePerHour: (totalMessages / hours).toFixed(2),
        mostActiveDay: `${DAYS[mostActiveDay.index]} (${countMessages(mostActiveDay.count)})`,
        mostActiveTimes: activity.mostActiveBlocks
          .map(({ block, count }) => `${formatTimeBlock(block)} (${count})`)
          .join(", "),
        peakActivity: {
          day: DAYS[peak.day],
          time: formatTimeBlock(peak.block),
          count: peak.count,
        },
        hourlyMessages: activity.hourlyMessages,
        monthlyMessages: activity.monthlyMessages,
        heatmapData: activity.heatmapData,
      });
    } catch (error: unknown) {
      console.error("[guild/heatmap] Error:", (error as Error).message);
      res.status(500).json({ error: "Failed to fetch heatmap data" });
    }
  }),
);

// ─── GET /guild/mentions ─────────────────────────────────────────
// Shows top 10 users who have mentioned a specific user.
// Query: ?guildId=...&userId=...&years=...&months=...&days=...&channelId=...
//        &requesterUserId=... (counts only channels the requester can read)
router.get(
  "/guild/mentions",
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.query.userId as string;
    if (!userId) {
      return res
        .status(400)
        .json({ error: "userId query parameter is required" });
    }
    const request = await readStatsRequest(req, res);
    if (!request) return;

    try {
      const { mentioners, totalMentions, averagePerMentioner } =
        await countMentioners(
          getMongoDb().collection("Messages"),
          request.match,
          userId,
        );

      res.json({
        targetUserId: userId,
        timePeriod: request.period.label,
        countedAs: "messages that mention the user, or reply to and ping them",
        totalMentions,
        uniqueMentioners: mentioners.length,
        averageMentionsPerUser: parseFloat(averagePerMentioner.toFixed(1)),
        topMentioners: mentioners.slice(0, 10).map((mentioner, index) => ({
          rank: index + 1,
          userId: mentioner._id,
          username: mentioner.username,
          count: mentioner.count,
          percentage: parseFloat(
            ((mentioner.count / totalMentions) * 100).toFixed(1),
          ),
        })),
      });
    } catch (error: unknown) {
      console.error("[guild/mentions] Error:", (error as Error).message);
      res.status(500).json({ error: "Failed to fetch mentions leaderboard" });
    }
  }),
);

// ─── GET /guild/leaderboard ──────────────────────────────────────
// Shows message leaderboard for a specified time period.
// Query: ?guildId=...&years=...&months=...&days=...&channelId=...
//        &requesterUserId=... (counts only channels the requester can read)
router.get(
  "/guild/leaderboard",
  asyncHandler(async (req: Request, res: Response) => {
    const request = await readStatsRequest(req, res, { days: 7 });
    if (!request) return;

    try {
      const { totalMessages, people, averagePerPerson } = summariseAuthors(
        await countByAuthor(
          getMongoDb().collection("Messages"),
          request.match,
        ),
      );

      res.json({
        timePeriod: request.period.label,
        totalMessages,
        activeUsers: people.length,
        averageMessagesPerUser: parseFloat(averagePerPerson.toFixed(1)),
        topContributors: people.slice(0, 20).map((person, index) => ({
          rank: index + 1,
          userId: person._id,
          username: person.username,
          count: person.count,
        })),
      });
    } catch (error: unknown) {
      console.error("[guild/leaderboard] Error:", (error as Error).message);
      res.status(500).json({ error: "Failed to fetch message leaderboard" });
    }
  }),
);

// ─── GET /guild/word-frequencies ─────────────────────────────────
// Generate word frequency analysis for a user.
// Query: ?guildId=...&userId=...&years=...&months=...&days=...&limit=...
//        &requesterUserId=... (counts only channels the requester can read)
//
// Uses cursor-based streaming with content-only projection to avoid
// OOM crashes — the original .toArray() approach loaded 664K+ full
// message documents into heap simultaneously, exhausting the V8 heap
// when 10 parallel calls hit this endpoint.
router.get(
  "/guild/word-frequencies",
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.query.userId as string;
    if (!userId) {
      return res
        .status(400)
        .json({ error: "userId query parameter is required" });
    }
    const request = await readStatsRequest(req, res);
    if (!request) return;
    const limit = positiveWholeNumber(req.query.limit, {
      fallback: 150,
      max: 1_000,
    });

    try {
      const counter = new WordCounter(
        DiscordWrapper.getClient("lupos").user?.id,
      );
      let totalMessages = 0;
      const cursor = getMongoDb()
        .collection("Messages")
        .find(
          { ...request.match, "author.id": userId },
          { projection: { _id: 0, content: 1 } },
        );
      for await (const message of cursor) {
        totalMessages++;
        counter.add(message.content);
      }

      if (totalMessages === 0) {
        return res.json({
          totalMessages: 0,
          words: [],
        });
      }

      res.json({
        totalMessages,
        timePeriod: request.period.label,
        words: counter.top(limit),
      });
    } catch (error: unknown) {
      console.error(
        "[guild/word-frequencies] Error:",
        (error as Error).message,
      );
      res.status(500).json({ error: "Failed to fetch word frequencies" });
    }
  }),
);

// ─── GET /guild/voice-members ────────────────────────────────────
// Who is in which voice channel. Query: ?guildId=...
//        &requesterUserId=... (names only channels the requester can read)
router.get(
  "/guild/voice-members",
  asyncHandler(async (req: Request, res: Response) => {
    try {
      const guildId =
        (req.query.guildId as string) || config.GUILD_ID_CLOCK_CREW || "";
      const client = DiscordWrapper.getClient("lupos");
      const guild = client.guilds.cache.get(guildId);
      if (!guild) {
        return res.status(404).json({ error: "Guild not found" });
      }

      const isReadable = await readableChannels(req, res, guild);
      if (!isReadable) return;

      const voiceChannelMembers = guild.channels.cache.filter(
        (channel) =>
          isReadable(channel.id) &&
          (channel.type === ChannelType.GuildVoice ||
            (channel.type as unknown as number) === 13) &&
          (channel as import("discord.js").VoiceChannel).members &&
          (channel as import("discord.js").VoiceChannel).members.size > 0,
      );

      const channels = voiceChannelMembers.map((channel) => {
        const voiceChannel = channel as
          | import("discord.js").VoiceChannel
          | import("discord.js").StageChannel;
        return {
          id: voiceChannel.id,
          name: voiceChannel.name,
          memberCount: voiceChannel.members.size,
          members: voiceChannel.members.map((member) => ({
            id: member.id,
            displayName: member.displayName,
            username: member.user.username,
            ...(presenceVisible(client) && {
              status: member.presence?.status || "offline",
            }),
            voiceState: {
              mute: member.voice.mute || false,
              deaf: member.voice.deaf || false,
              selfMute: member.voice.selfMute || false,
              selfDeaf: member.voice.selfDeaf || false,
              streaming:
                (member.voice as unknown as { streaming?: boolean })
                  .streaming || false,
              cameraOn: member.voice.selfVideo || false,
            },
          })),
        };
      });

      res.json({
        guildId,
        guildName: guild.name,
        channels,
      });
    } catch (error: unknown) {
      console.error("[guild/voice-members] Error:", (error as Error).message);
      res.status(500).json({ error: "Failed to fetch voice channel members" });
    }
  }),
);

/**
 * The member's voice connection, or null when they are in no channel, or
 * in one the requester cannot read: its name alone would give it away.
 */
async function describeVoiceState(
  member: GuildMember | null,
  requesterUserId: unknown,
) {
  const voice = member?.voice;
  if (!voice?.channel) return null;
  const { channel } = voice;
  const scope = await scopeStatsToRequester(
    channel.guild,
    requesterUserId,
    channel.id,
  );
  if (!scope.allowed) return null;
  return {
    channelName: channel.name,
    deaf: voice.deaf || voice.selfDeaf || false,
    mute: voice.mute || voice.selfMute || false,
    streaming: voice.streaming || false,
    cameraOn: voice.selfVideo || false,
    suppress: voice.suppress || false,
  };
}

// ─── GET /guild/user-profile ─────────────────────────────────────
// Query: ?guildId=...&userId=...&requesterUserId=...
router.get(
  "/guild/user-profile",
  asyncHandler(async (req: Request, res: Response) => {
    try {
      const { userId, guildId = config.GUILD_ID_CLOCK_CREW || "" } =
        req.query as { userId?: string; guildId?: string };
      if (!userId) {
        return res.status(400).json({ error: "userId is required" });
      }

      const client = DiscordWrapper.getClient("lupos");
      const guild = client.guilds.cache.get(guildId);
      if (!guild) {
        return res.status(404).json({ error: "Guild not found" });
      }

      let member: GuildMember | null = guild.members.cache.get(userId) || null;
      if (!member) {
        try {
          member = await guild.members.fetch(userId);
        } catch {
          // member not in guild or failed to fetch
        }
      }

      let user: User | null = client.users.cache.get(userId) || null;
      if (!user) {
        try {
          user = await client.users.fetch(userId);
        } catch {
          // user failed to fetch
        }
      }

      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      const accentColor = user.accentColor;
      const toHex = (colorValue: number) =>
        "#" + colorValue.toString(16).padStart(6, "0").toUpperCase();
      const hexColor = accentColor ? toHex(accentColor) : null;

      // Get presence & activities
      const presence = member?.presence;
      const customStatus =
        presence?.activities?.find((activity) => activity.type === 4)?.state ||
        null;
      const activities =
        presence?.activities
          ?.filter((activity) => activity.type !== 4)
          ?.map((activity) => {
            const types = [
              "Playing",
              "Streaming",
              "Listening to",
              "Watching",
              "Custom",
              "Competing",
            ];
            const state = activity.state ? `: (${activity.state})` : "";
            return `${types[activity.type]} ${activity.name}${state}`;
          }) || [];

      // Permissions
      const administrator = member
        ? member.permissions.has("Administrator")
        : false;
      const moderationPermissionsList = [
        "ManageMessages",
        "KickMembers",
        "BanMembers",
        "ManageRoles",
      ] as const;
      const moderationPermissions = member
        ? moderationPermissionsList.filter((permission) =>
            member.permissions.has(permission),
          )
        : [];

      // Manageable
      const kickable = member?.kickable || false;
      const manageable = member?.manageable || false;

      // Roles
      const roles = member
        ? member.roles.cache
            .filter((role) => role.name !== "@everyone")
            .map((role) => role.name)
        : [];
      const highestRole = member?.roles?.highest?.name || null;
      const displayColor =
        member && member.displayHexColor !== "#000000"
          ? member.displayHexColor
          : null;

      const voiceState = await describeVoiceState(
        member,
        req.query.requesterUserId,
      );

      const profileData = {
        id: user.id,
        username: user.username,
        displayName: user.displayName || user.globalName || user.username,
        nickname: member?.nickname || null,
        globalName: user.globalName || null,
        // size 512 matches the pre-attached reference path — the agent
        // passes this URL into generate_image as a likeness reference,
        // and the CDN default (128px) is too small for that.
        avatarUrl: member
          ? member.displayAvatarURL({ size: 512 })
          : user.displayAvatarURL({ size: 512 }),
        bannerUrl: user.bannerURL() || null,
        profileColor: hexColor,
        ...(presenceVisible(client)
          ? {
              presenceAvailable: true,
              status: presence?.status || "offline",
              activePlatforms:
                presence?.status === "online" && presence.clientStatus
                  ? Object.keys(presence.clientStatus)
                  : [],
              customStatus,
              activities,
            }
          : presenceNotice(client)),
        accountCreatedAt: user.createdAt.toISOString(),
        joinedAt: member?.joinedTimestamp
          ? new Date(member.joinedTimestamp).toISOString()
          : null,
        boostingSince: member?.premiumSinceTimestamp
          ? new Date(member.premiumSinceTimestamp).toISOString()
          : null,
        administrator,
        moderationPermissions,
        kickable,
        manageable,
        roles,
        highestRole,
        displayColor,
        voiceState,
        // Active timeout (null when not timed out) — parity with the old
        // hand-built participant dossier so the agent loses nothing by
        // fetching profiles on demand.
        timedOutUntil:
          member?.communicationDisabledUntilTimestamp &&
          member.communicationDisabledUntilTimestamp > Date.now()
            ? new Date(member.communicationDisabledUntilTimestamp).toISOString()
            : null,
        isBot: user.bot,
      };

      res.json(profileData);
    } catch (error: unknown) {
      console.error("[guild/user-profile] Error:", (error as Error).message);
      res.status(500).json({ error: "Failed to fetch user profile" });
    }
  }),
);

// ─── GET /guild/channel-stats ────────────────────────────────────
// Per-channel message counts. Query: ?guildId=...&days=... (7, at most 90)
//        &requesterUserId=... (ranks only channels the requester can read)
router.get(
  "/guild/channel-stats",
  asyncHandler(async (req: Request, res: Response) => {
    try {
      const guildId =
        (req.query.guildId as string) || config.GUILD_ID_CLOCK_CREW || "";
      const days = positiveWholeNumber(req.query.days, {
        fallback: 7,
        max: 90, // Cap to prevent massive database scan
      });

      const client = DiscordWrapper.getClient("lupos");
      const guild = client.guilds.cache.get(guildId);
      if (!guild) {
        return res.status(404).json({ error: "Guild not found" });
      }

      // With a requester, only the channels they can read are ranked.
      const channelScope = await scopeStatsToRequester(
        guild,
        req.query.requesterUserId,
        undefined,
      );
      if (!channelScope.allowed) {
        return res
          .status(channelScope.status)
          .json({ error: channelScope.error });
      }

      const { unixStartDate } = resolveLookback(
        { years: 0, months: 0, days },
        guild,
      );
      const channels = await countByChannel(
        getMongoDb().collection("Messages"),
        {
          ...COUNTED_MESSAGES,
          guildId,
          createdTimestamp: { $gte: unixStartDate },
          ...(channelScope.channelFilter && {
            channelId: channelScope.channelFilter,
          }),
        },
      );

      res.json({
        guildId,
        guildName: guild.name,
        days,
        channels: channels.map((channel) => ({
          channelId: channel._id,
          // An archived thread has left the cache; its messages name it.
          channelName:
            guild.channels.cache.get(channel._id)?.name ??
            channel.channelName ??
            "unknown-channel",
          messageCount: channel.messageCount,
          uniqueUsersCount: channel.uniqueUsers,
          messagesPerDay: parseFloat((channel.messageCount / days).toFixed(1)),
          topUser: {
            ...channel.topUser,
            name: channel.topUser.name ?? "Unknown",
          },
        })),
      });
    } catch (error: unknown) {
      console.error("[guild/channel-stats] Error:", (error as Error).message);
      res.status(500).json({ error: "Failed to fetch channel activity stats" });
    }
  }),
);

// ============================================================
// Gold — Lupos agent economy endpoints
// ============================================================
// Consumed by tools-service's Discord tools (get_discord_gold_balance,
// give_discord_gold, mug_discord_gold). All caps and clamps are
// enforced in luposAgentGold — these routes are thin adapters.
// give/mug take the conversation's requesterUserId (≤5 gold actions per
// requester per UTC day per guild → 429) and scopeGuildId (a different
// guildId → 403).

/**
 * The give/mug preconditions beyond the required fields: guildId inside
 * the conversation's guild, and a well-formed requester id.
 */
function goldRequestRefusal(body: ActionBody): ActionResponse | null {
  if (body.scopeGuildId && body.scopeGuildId !== body.guildId) {
    return { status: 403, body: { ok: false, error: SCOPE_ERROR } };
  }
  if (body.requesterUserId && !isSnowflake(body.requesterUserId)) {
    return {
      status: 400,
      body: { ok: false, error: "requesterUserId must be a Discord id" },
    };
  }
  return null;
}

/** A spent requester allowance is a 429; every other result is a 200. */
function sendGoldResult(
  res: Response,
  result: { ok: boolean; reason?: string; summary?: string },
) {
  if (!result.ok && result.reason === "requester_cap") {
    return res.status(429).json({ ok: false, error: result.summary });
  }
  return res.json(result);
}

// ─── GET /gold/balance ──────────────────────────────────────────
// Query: ?guildId=...&userId=...
router.get(
  "/gold/balance",
  asyncHandler(async (req: Request, res: Response) => {
    const guildId = req.query.guildId as string;
    const userId = req.query.userId as string;
    if (!guildId || !userId) {
      return res.status(400).json({ error: "guildId and userId are required" });
    }
    const client = DiscordWrapper.getClient("lupos");
    res.json(await luposGetGoldBalance(client, guildId, userId));
  }),
);

// ─── POST /gold/give ────────────────────────────────────────────
// Body: { guildId, targetUserId, amount?, note?, requesterUserId?, scopeGuildId? }
router.post(
  "/gold/give",
  asyncHandler(async (req: Request, res: Response) => {
    const body = actionBody(req);
    const { guildId, targetUserId, amount, note, requesterUserId } =
      req.body || {};
    if (!guildId || !targetUserId) {
      return res
        .status(400)
        .json({ error: "guildId and targetUserId are required" });
    }
    const refusal = goldRequestRefusal(body);
    if (refusal) return sendAction(res, refusal);
    const client = DiscordWrapper.getClient("lupos");
    const guild = await client.guilds.fetch(guildId).catch(() => null);
    if (!guild) return res.status(404).json({ error: "Guild not found" });
    sendGoldResult(
      res,
      await luposGiveGold(
        client,
        guild,
        targetUserId,
        Number(amount) || 0,
        note,
        requesterUserId || undefined,
      ),
    );
  }),
);

// ─── POST /gold/mug ─────────────────────────────────────────────
// Body: { guildId, channelId?, targetUserId, amount?, note?, requesterUserId?, scopeGuildId? }
router.post(
  "/gold/mug",
  asyncHandler(async (req: Request, res: Response) => {
    const body = actionBody(req);
    const { guildId, channelId, targetUserId, amount, note, requesterUserId } =
      req.body || {};
    if (!guildId || !targetUserId) {
      return res
        .status(400)
        .json({ error: "guildId and targetUserId are required" });
    }
    const refusal = goldRequestRefusal(body);
    if (refusal) return sendAction(res, refusal);
    const client = DiscordWrapper.getClient("lupos");
    const guild = await client.guilds.fetch(guildId).catch(() => null);
    if (!guild) return res.status(404).json({ error: "Guild not found" });
    sendGoldResult(
      res,
      await luposMugGold(
        client,
        guild,
        channelId,
        targetUserId,
        Number(amount) || 0,
        note,
        requesterUserId || undefined,
      ),
    );
  }),
);

export default router;
