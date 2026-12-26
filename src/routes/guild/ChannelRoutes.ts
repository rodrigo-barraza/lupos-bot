// ============================================================
// ChannelRoutes — a server's channels, threads and custom emojis
// ============================================================

import type { Request, Response } from "express";
import { asyncHandler } from "@rodrigo-barraza/utilities-library/express";
import { ChannelType } from "discord.js";
import type { GuildChannel, TextChannel, Guild } from "discord.js";

import DiscordWrapper from "#root/wrappers/DiscordWrapper.ts";
import config from "#root/config.ts";
import {
  SCOPE_ERROR,
  fetchMember,
  isSnowflake,
} from "#root/services/discord/AgentActionGuards.ts";
import {
  computeVisibleChannels,
  isInView,
  viewOfRequester,
} from "#root/services/discord/ChannelVisibility.ts";
import { channelRecap } from "#root/services/discord/ChannelRecap.ts";
import type { RecapQuery } from "#root/services/discord/ChannelRecap.ts";
import { presenceVisible } from "#root/services/discord/PresenceVisibility.ts";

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
  const view = await viewOfRequester(guild, req.query.requesterUserId);
  if (!view.allowed) {
    res.status(view.status).json({ error: view.error });
    return null;
  }
  return (channelId) => isInView(view.readable, channelId);
}

// ─── GET /guild/channels ────────────────────────────────────────
// Returns text channels for a guild, sorted by position.
// Query: ?guildId=...&requesterUserId=... (lists only channels they can read)

export const listChannels = asyncHandler(
  async (req: Request, res: Response) => {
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
  },
);

// ─── GET /guild/emojis ──────────────────────────────────────────
// Returns all custom emojis for a guild (for the emoji picker).
// Query: ?guildId=...

export function listEmojis(req: Request, res: Response) {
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
}

// ─── GET /guild/visible-channels ────────────────────────────────
// The channels a member can read (ViewChannel + ReadMessageHistory),
// or with no userId what @everyone can read, plus the cached threads
// under them. tools-service limits archive-backed results to these.
// Query: ?guildId=...&userId=...
//
// Returns: { guildId, userId|null, channelIds: [...], threadIds: [...] }
export const visibleChannels = asyncHandler(
  async (req: Request, res: Response) => {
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
  },
);

// ─── GET /guild/channel-recap ───────────────────────────────────
// "What did I miss?" — a channel's recent messages, read live, for the
// catch_up_discord_channel tool. Only a channel the requester can read.
// Query: ?guildId&channelId&requesterUserId&hours?&sinceMyLastMessage?
//        &scopeGuildId?
// Returns: { channel, from, to, sinceYourLastMessage?, count, truncated,
//            messages: [{ id, time, author, content, replyTo?, url, … }] }
export const recapChannel = asyncHandler(
  async (req: Request, res: Response) => {
    const { status, body } = await channelRecap(
      DiscordWrapper.getClient("lupos"),
      req.query as unknown as RecapQuery,
    );
    res.status(status).json(body);
  },
);

// ─── GET /guild/voice-members ────────────────────────────────────
// Who is in which voice channel. Query: ?guildId=...
//        &requesterUserId=... (names only channels the requester can read)
export const voiceMembers = asyncHandler(
  async (req: Request, res: Response) => {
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
  },
);
