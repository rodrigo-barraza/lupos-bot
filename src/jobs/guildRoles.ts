// ============================================================
// guildRoles — who wears a role, for the jobs that hand roles out
// ============================================================
// discord.js knows only the members it has seen since the last start, so
// asking its cache who wears a role misses almost everyone in a large
// guild. Discord has no request for the members of one role; the complete
// answer is the whole member list. It is read page by page over REST and
// handed to the caller as bare ids, so it never enters the discord.js
// cache, where every member would stay in the heap until the next restart.
// ============================================================

import { Events, RESTJSONErrorCodes, Routes } from "discord.js";
import type { APIGuildMember, Guild } from "discord.js";
import { assertGuildMembersIntent } from "#root/wrappers/DiscordWrapper.ts";

export interface ListedMember {
  id: string;
  username: string;
  roleIds: string[];
}

/** `gone`: the member is no longer in the guild. `failed`: worth retrying. */
export type RoleChange = "done" | "gone" | "failed";

/** The most members Discord returns in one page. */
const MEMBERS_PER_PAGE = 1000;
/** How long to wait before reading the list again after a failed read. */
const RELIST_AFTER_FAILURE_MS = 10 * 60_000;
/** How long one read serves every job that asks. */
const LIST_KEPT_MS = 5 * 60_000;

/** Discord's own answers for someone who is not in the guild. */
const NOT_IN_GUILD_CODES = new Set<unknown>([
  RESTJSONErrorCodes.UnknownMember,
  RESTJSONErrorCodes.UnknownUser,
]);

export function isNotInGuild(error: unknown): boolean {
  return NOT_IN_GUILD_CODES.has((error as { code?: unknown })?.code);
}

const recentReads = new Map<string, Promise<ListedMember[]>>();

async function readAllMembers(guild: Guild): Promise<ListedMember[]> {
  assertGuildMembersIntent(guild);
  const members: ListedMember[] = [];
  let after = "0";
  for (;;) {
    const page = (await guild.client.rest.get(Routes.guildMembers(guild.id), {
      query: new URLSearchParams({ limit: String(MEMBERS_PER_PAGE), after }),
    })) as APIGuildMember[];
    for (const { user, roles } of page) {
      members.push({ id: user.id, username: user.username, roleIds: roles });
    }
    if (page.length < MEMBERS_PER_PAGE) return members;
    after = page[page.length - 1].user.id;
  }
}

/**
 * Every member of the guild, as of a few minutes ago at most: at startup
 * several jobs want the list, and one read serves them all.
 */
export function listGuildMembers(guild: Guild): Promise<ListedMember[]> {
  const recent = recentReads.get(guild.id);
  if (recent) return recent;
  const forget = () => recentReads.delete(guild.id);
  const read = readAllMembers(guild);
  recentReads.set(guild.id, read);
  read.then(() => setTimeout(forget, LIST_KEPT_MS).unref(), forget);
  return read;
}

/** Keep the shared list true, so that a job run again does not repeat this. */
function noteInRecentRead(
  guild: Guild,
  action: "add" | "remove",
  userId: string,
  roleId: string,
): void {
  recentReads.get(guild.id)?.then(
    (members) => {
      const member = members.find(({ id }) => id === userId);
      if (!member) return;
      const others = member.roleIds.filter((id) => id !== roleId);
      member.roleIds = action === "add" ? [...others, roleId] : others;
    },
    () => {}, // whoever asked for the list hears that it failed
  );
}

/** Give or take a role by user id, whether or not the member is in memory. */
export async function changeRole(
  guild: Guild,
  action: "add" | "remove",
  userId: string,
  roleId: string,
): Promise<RoleChange> {
  try {
    if (action === "add") {
      await guild.members.addRole({ user: userId, role: roleId });
    } else {
      await guild.members.removeRole({ user: userId, role: roleId });
    }
    noteInRecentRead(guild, action, userId, roleId);
    return "done";
  } catch (error: unknown) {
    if (isNotInGuild(error)) return "gone";
    console.error(
      `❌ [guildRoles] Could not ${action} role ${roleId} for ${userId}:`,
      error,
    );
    return "failed";
  }
}

/**
 * The wearers of one role that a job passes around. The member list is
 * read once per process; from then on the job's own changes, departures
 * and whoever discord.js has in memory keep it current. Anyone whose roles
 * change by other hands, or who comes back, is in memory from then on.
 */
export class RoleHolders {
  readonly roleId: string;
  private readonly known = new Set<string>();
  /** Whether the member list was read. Until then only some are known. */
  isListed = false;
  private listAgainAt = 0;
  private isWatching = false;

  constructor(roleId: string) {
    this.roleId = roleId;
  }

  /** Leaving the server takes the role too. */
  private watchDepartures(guild: Guild): void {
    if (this.isWatching) return;
    this.isWatching = true;
    guild.client.on(Events.GuildMemberRemove, (member) => {
      if (member.guild.id === guild.id) this.known.delete(member.id);
    });
  }

  async current(guild: Guild): Promise<Set<string>> {
    this.watchDepartures(guild);
    if (!this.isListed && Date.now() >= this.listAgainAt) {
      try {
        for (const member of await listGuildMembers(guild)) {
          if (member.roleIds.includes(this.roleId)) this.known.add(member.id);
        }
        this.isListed = true;
      } catch (error: unknown) {
        this.listAgainAt = Date.now() + RELIST_AFTER_FAILURE_MS;
        console.error(
          `❌ [guildRoles] Could not list who holds role ${this.roleId}; going by the members in memory for now:`,
          error,
        );
      }
    }
    for (const userId of this.known) {
      const member = guild.members.cache.get(userId);
      if (member && !member.partial && !member.roles.cache.has(this.roleId)) {
        this.known.delete(userId);
      }
    }
    const inMemory = guild.roles.cache.get(this.roleId)?.members;
    for (const userId of inMemory?.keys() ?? []) this.known.add(userId);
    return new Set(this.known);
  }

  async add(guild: Guild, userId: string): Promise<RoleChange> {
    const change = await changeRole(guild, "add", userId, this.roleId);
    if (change === "done") this.known.add(userId);
    return change;
  }

  async remove(guild: Guild, userId: string): Promise<RoleChange> {
    const change = await changeRole(guild, "remove", userId, this.roleId);
    if (change !== "failed") this.known.delete(userId);
    return change;
  }
}
