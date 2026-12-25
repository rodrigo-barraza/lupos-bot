// ============================================================
// UserProfileRoutes — everything Discord tells about one person
// ============================================================

import type { Request, Response } from "express";
import { asyncHandler } from "@rodrigo-barraza/utilities-library/express";
import type { Client, Guild, GuildMember, Presence, User } from "discord.js";

import DiscordWrapper from "#root/wrappers/DiscordWrapper.ts";
import config from "#root/config.ts";
import {
  isInView,
  viewOfRequester,
} from "#root/services/discord/ChannelVisibility.ts";
import {
  presenceNotice,
  presenceVisible,
} from "#root/services/discord/PresenceVisibility.ts";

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
  const view = await viewOfRequester(channel.guild, requesterUserId);
  if (!view.allowed || !isInView(view.readable, channel.id)) return null;
  return {
    channelName: channel.name,
    deaf: voice.deaf || voice.selfDeaf || false,
    mute: voice.mute || voice.selfMute || false,
    streaming: voice.streaming || false,
    cameraOn: voice.selfVideo || false,
    suppress: voice.suppress || false,
  };
}

/** The member, from memory or Discord; null when not in the server. */
async function findMember(
  guild: Guild,
  userId: string,
): Promise<GuildMember | null> {
  const member = guild.members.cache.get(userId) || null;
  if (member) return member;
  try {
    return await guild.members.fetch(userId);
  } catch {
    // member not in guild or failed to fetch
    return null;
  }
}

/** The account, from memory or Discord; null when there is none. */
async function findUser(client: Client, userId: string): Promise<User | null> {
  const user = client.users.cache.get(userId) || null;
  if (user) return user;
  try {
    return await client.users.fetch(userId);
  } catch {
    // user failed to fetch
    return null;
  }
}

/** The custom status, and what else they are doing, in words. */
function describeActivities(presence: Presence | null | undefined) {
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
  return { customStatus, activities };
}

const MODERATION_PERMISSIONS = [
  "ManageMessages",
  "KickMembers",
  "BanMembers",
  "ManageRoles",
] as const;

/** What the member may do, and what the bot may do to them. */
function describeStanding(member: GuildMember | null) {
  const administrator = member
    ? member.permissions.has("Administrator")
    : false;
  const moderationPermissions = member
    ? MODERATION_PERMISSIONS.filter((permission) =>
        member.permissions.has(permission),
      )
    : [];
  const kickable = member?.kickable || false;
  const manageable = member?.manageable || false;
  return { administrator, moderationPermissions, kickable, manageable };
}

function describeRoles(member: GuildMember | null) {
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
  return { roles, highestRole, displayColor };
}

/** The names, pictures and colour of the account and its server profile. */
function describeIdentity(
  user: User,
  member: GuildMember | null,
  profileColor: string | null,
) {
  return {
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
    profileColor,
  };
}

/** Online status and activities, or that presence is not known. */
function describePresence(
  client: Client,
  presence: Presence | null | undefined,
  { customStatus, activities }: ReturnType<typeof describeActivities>,
) {
  return presenceVisible(client)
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
    : presenceNotice(client);
}

/** When the account was made, joined the server and began to boost it. */
function describeDates(user: User, member: GuildMember | null) {
  return {
    accountCreatedAt: user.createdAt.toISOString(),
    joinedAt: member?.joinedTimestamp
      ? new Date(member.joinedTimestamp).toISOString()
      : null,
    boostingSince: member?.premiumSinceTimestamp
      ? new Date(member.premiumSinceTimestamp).toISOString()
      : null,
  };
}

/**
 * Active timeout (null when not timed out) — parity with the old
 * hand-built participant dossier so the agent loses nothing by
 * fetching profiles on demand.
 */
function timedOutUntil(member: GuildMember | null): string | null {
  return member?.communicationDisabledUntilTimestamp &&
    member.communicationDisabledUntilTimestamp > Date.now()
    ? new Date(member.communicationDisabledUntilTimestamp).toISOString()
    : null;
}

// ─── GET /guild/user-profile ─────────────────────────────────────
// Query: ?guildId=...&userId=...&requesterUserId=...
export const userProfile = asyncHandler(async (req: Request, res: Response) => {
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

    const member = await findMember(guild, userId);
    const user = await findUser(client, userId);
    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    const accentColor = user.accentColor;
    const toHex = (colorValue: number) =>
      "#" + colorValue.toString(16).padStart(6, "0").toUpperCase();
    const hexColor = accentColor ? toHex(accentColor) : null;

    const presence = member?.presence;
    const doing = describeActivities(presence);
    const standing = describeStanding(member);
    const roles = describeRoles(member);
    const voiceState = await describeVoiceState(
      member,
      req.query.requesterUserId,
    );

    res.json({
      ...describeIdentity(user, member, hexColor),
      ...describePresence(client, presence, doing),
      ...describeDates(user, member),
      ...standing,
      ...roles,
      voiceState,
      timedOutUntil: timedOutUntil(member),
      isBot: user.bot,
    });
  } catch (error: unknown) {
    console.error("[guild/user-profile] Error:", (error as Error).message);
    res.status(500).json({ error: "Failed to fetch user profile" });
  }
});
