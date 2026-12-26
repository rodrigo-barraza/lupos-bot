// ============================================================
// MemberList — a server's member list as Discord's sidebar shows it
// ============================================================

import type {
  Activity,
  Guild,
  GuildMember,
  Presence,
  Role,
  User,
} from "discord.js";

import utilities from "#root/utilities.ts";
import { presenceNotice } from "#root/services/discord/PresenceVisibility.ts";

interface RoleColors {
  primary: string;
  secondary: string | null;
  tertiary: string | null;
}

interface RoleTag {
  name: string;
  color: string | null;
  iconUrl: string | null;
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
  roleColors?: RoleColors;
  badges?: string[];
  roleTags?: RoleTag[];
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
export interface TransformedGuildMembers {
  guildId: string;
  guildName: string;
  totalOnline: number;
  totalMembers: number;
  roles: RoleGroup[];
  bots: MemberData[];
  presenceAvailable: boolean;
  presenceNote?: string;
}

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

/** A display-worthy activity from presence: a game, else the custom status. */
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

/** A member's roles, highest first; none when they cannot be read. */
function sortedRolesOf(member: GuildMember, guild: Guild): Role[] {
  try {
    return [
      ...member.roles.cache
        .filter((r: Role) => r.id !== guild.id) // Exclude @everyone
        .sort((a: Role, b: Role) => b.position - a.position)
        .values(),
    ];
  } catch {
    /* roles cache unavailable */
    return [];
  }
}

/** The colours of the role that colours a member's name, as hex. */
function roleColorsOf(member: GuildMember): RoleColors | null {
  try {
    const colorRole = member.roles.color;
    if (colorRole?.colors) {
      const { primaryColor, secondaryColor, tertiaryColor } = colorRole.colors;
      if (primaryColor) {
        return {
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
  return null;
}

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

/** The badges on an account, by its public flags. */
function badgesOf(member: GuildMember): string[] {
  const badges: string[] = [];
  try {
    const userFlags = member.user.flags?.bitfield;
    if (userFlags) {
      for (const [bit, id] of BADGE_MAP) {
        if ((userFlags & bit) === bit) badges.push(id);
      }
    }
  } catch {
    /* user flags unavailable */
  }
  return badges;
}

/** The three highest roles, as tags beside the name. */
function roleTagsOf(sortedRoles: Role[]): RoleTag[] {
  try {
    return sortedRoles.slice(0, 3).map((r: Role) => ({
      name: r.name,
      color: r.hexColor && r.hexColor !== "#000000" ? r.hexColor : null,
      iconUrl: r.iconURL?.() || null,
    }));
  } catch {
    /* role tags unavailable */
    return [];
  }
}

function describeMember(member: GuildMember, sortedRoles: Role[]): MemberData {
  const roleColors = roleColorsOf(member);
  const badges = badgesOf(member);
  const roleTags = roleTagsOf(sortedRoles);
  return {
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
}

/** Members under their hoisted role; people and bots without one apart. */
interface GroupedMembers {
  roleMap: Map<string, RoleGroup>;
  ungrouped: MemberData[];
  ungroupedBots: MemberData[];
}

function groupMembers(
  guild: Guild,
  members: Iterable<GuildMember>,
): GroupedMembers {
  const roleMap = new Map<string, RoleGroup>();
  const ungrouped: MemberData[] = [];
  const ungroupedBots: MemberData[] = [];

  for (const member of members) {
    try {
      const sortedRoles = sortedRolesOf(member, guild);
      const hoistedRole = sortedRoles.find((r: Role) => r.hoist);
      const memberData = describeMember(member, sortedRoles);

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
  return { roleMap, ungrouped, ungroupedBots };
}

const byDisplayName = (a: MemberData, b: MemberData) =>
  a.displayName.localeCompare(b.displayName);

/** The groups as the list shows them: by role, then "Online". */
function orderGroups({ roleMap, ungrouped }: GroupedMembers): RoleGroup[] {
  const roles: RoleGroup[] = Array.from(roleMap.values())
    .sort((a, b) => b.position - a.position)
    .map((role) => ({
      ...role,
      members: role.members.sort(byDisplayName),
    }));

  if (ungrouped.length > 0) {
    roles.push({
      id: "online",
      name: "Online",
      color: null,
      position: -1,
      members: ungrouped.sort(byDisplayName),
    });
  }
  return roles;
}

/**
 * Transforms, groups, and formats raw guild members data into hoist roles & flat sections.
 * Optimized to be a pure, high-performance CPU-bound operation.
 */
export function formatMembersData(guild: Guild): TransformedGuildMembers {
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

  const allVisible = new Map<string, GuildMember>([
    ...onlineMembers,
    ...offlineBots,
  ]);

  const groups = groupMembers(guild, allVisible.values());

  return {
    guildId: guild.id,
    guildName: guild.name,
    totalOnline: onlineMembers.size + offlineBots.size,
    totalMembers: guild.memberCount,
    roles: orderGroups(groups),
    bots: groups.ungroupedBots.sort(byDisplayName),
    // Without presence the list is only the bots: say so.
    ...presenceNotice(guild.client),
  };
}
