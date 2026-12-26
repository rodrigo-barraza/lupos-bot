// ============================================================
// StatsRoutes — who wrote what, when and where, from the archive
// ============================================================

import type { Request, Response } from "express";
import { asyncHandler } from "@rodrigo-barraza/utilities-library/express";
import type { Guild } from "discord.js";

import DiscordWrapper from "#root/wrappers/DiscordWrapper.ts";
import config from "#root/config.ts";
import { COUNTED_MESSAGES } from "#root/constants/QueryFilters.ts";
import {
  getMongoDb,
  resolveLookback,
} from "#root/commands/utility/commandUtils.ts";
import type {
  DefaultPeriod,
  ResolvedPeriod,
} from "#root/commands/utility/commandUtils.ts";
import {
  positiveWholeNumber,
  readLookback,
} from "#root/routes/queryNumbers.ts";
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
import { WordCounter } from "#root/utilities/WordCounter.ts";
import { fetchMember } from "#root/services/discord/AgentActionGuards.ts";
import { scopeStatsToRequester } from "#root/services/discord/ChannelVisibility.ts";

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
  const lookback = readLookback(req.query);
  const period = resolveLookback(lookback, guild, defaultPeriod);
  const match = {
    ...COUNTED_MESSAGES,
    guildId,
    createdTimestamp: { $gte: period.unixStartDate },
    ...channelScope.filter,
  };
  return { guild, period, match };
}

// ─── GET /guild/heatmap ──────────────────────────────────────────
// Returns activity heatmap by day/hour for a user.
// Query: ?guildId=...&userId=...&channelId=...&years=...&months=...&days=...
//        &requesterUserId=... (counts only channels the requester can read)
// `actualDays` is what averagePerHour is taken over (see averagedHours).
export const heatmap = asyncHandler(async (req: Request, res: Response) => {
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
});

// ─── GET /guild/mentions ─────────────────────────────────────────
// Shows top 10 users who have mentioned a specific user.
// Query: ?guildId=...&userId=...&years=...&months=...&days=...&channelId=...
//        &requesterUserId=... (counts only channels the requester can read)
export const mentions = asyncHandler(async (req: Request, res: Response) => {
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
});

// ─── GET /guild/leaderboard ──────────────────────────────────────
// Shows message leaderboard for a specified time period.
// Query: ?guildId=...&years=...&months=...&days=...&channelId=...
//        &requesterUserId=... (counts only channels the requester can read)
export const leaderboard = asyncHandler(async (req: Request, res: Response) => {
  const request = await readStatsRequest(req, res, { days: 7 });
  if (!request) return;

  try {
    const people = await countByAuthor(
      getMongoDb().collection("Messages"),
      request.match,
    );
    const { total, average } = summariseAuthors(people);

    res.json({
      timePeriod: request.period.label,
      totalMessages: total,
      activeUsers: people.length,
      averageMessagesPerUser: parseFloat(average.toFixed(1)),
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
});

// ─── GET /guild/word-frequencies ─────────────────────────────────
// Generate word frequency analysis for a user.
// Query: ?guildId=...&userId=...&years=...&months=...&days=...&limit=...
//        &requesterUserId=... (counts only channels the requester can read)
//
// Uses cursor-based streaming with content-only projection to avoid
// OOM crashes — the original .toArray() approach loaded 664K+ full
// message documents into heap simultaneously, exhausting the V8 heap
// when 10 parallel calls hit this endpoint.
export const wordFrequencies = asyncHandler(
  async (req: Request, res: Response) => {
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
      const cursor = getMongoDb()
        .collection("Messages")
        .find(
          { ...request.match, "author.id": userId },
          { projection: { _id: 0, content: 1 } },
        );
      for await (const message of cursor) counter.add(message.content);

      if (counter.messages === 0) {
        return res.json({
          totalMessages: 0,
          words: [],
        });
      }

      res.json({
        // Like the words: only messages that gave one.
        totalMessages: counter.messages,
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
  },
);

// ─── GET /guild/channel-stats ────────────────────────────────────
// Per-channel message counts. Query: ?guildId=...&days=... (7, at most 90)
//        &requesterUserId=... (ranks only channels the requester can read)
export const channelStats = asyncHandler(
  async (req: Request, res: Response) => {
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
          ...channelScope.filter,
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
  },
);
