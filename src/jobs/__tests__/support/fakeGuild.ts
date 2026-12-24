// ============================================================
// fakeGuild — a guild larger than what discord.js has in memory
// ============================================================
// `people` is the truth at Discord. The member list is served over REST in
// real pages, roles change through members.addRole/removeRole, and
// `inMemory` names the few members the discord.js cache would hold. Leaving
// and coming back reach the client as the events Discord sends.
// ============================================================

import { vi } from "vitest";
import { Collection, Events } from "discord.js";
import type { Client, Guild } from "discord.js";

export const GUILD_ID = "609471635308937237";

export interface Person {
  id: string;
  username?: string;
  roleIds?: string[];
}

export function discordError(code: number, message = `Discord ${code}`): Error {
  return Object.assign(new Error(message), { code, status: 404 });
}

export function networkError(): Error {
  return Object.assign(new Error("getaddrinfo EAI_AGAIN"), {
    code: "EAI_AGAIN",
  });
}

export function makeFakeGuild({
  people,
  roleIds,
  inMemory = [],
}: {
  people: Person[];
  roleIds: string[];
  inMemory?: string[];
}) {
  const roles = new Map(
    people.map((person) => [person.id, new Set(person.roleIds ?? [])]),
  );

  const listMembers = vi.fn(
    async (_route: string, { query }: { query: URLSearchParams }) => {
      const after = BigInt(query.get("after")!);
      return people
        .filter((person) => roles.has(person.id) && BigInt(person.id) > after)
        .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))
        .slice(0, Number(query.get("limit")))
        .map((person) => ({
          user: { id: person.id, username: person.username ?? person.id },
          roles: [...roles.get(person.id)!],
        }));
    },
  );
  const rolesOf = (userId: string) => {
    const held = roles.get(userId);
    if (!held) throw discordError(10007, "Unknown Member");
    return held;
  };
  type RoleRequest = { user: string; role: string };
  const addRole = vi.fn(async ({ user, role }: RoleRequest) => {
    rolesOf(user).add(role);
  });
  const removeRole = vi.fn(async ({ user, role }: RoleRequest) => {
    rolesOf(user).delete(role);
  });

  type Listener = (subject: object) => void;
  const listeners: [string, Listener][] = [];
  const client = {
    rest: { get: listMembers },
    guilds: { cache: new Map() },
    channels: { cache: new Map() },
    users: { cache: new Map() },
    on: vi.fn((event: string, listener: Listener) => {
      listeners.push([event, listener]);
    }),
  };
  const emit = (event: string, subject: object) => {
    for (const [name, listener] of listeners) {
      if (name === event) listener(subject);
    }
  };
  const cached = new Set(inMemory);
  const cachedMember = (userId: string) =>
    cached.has(userId) && roles.has(userId)
      ? { partial: false, roles: { cache: roles.get(userId)! } }
      : undefined;
  const guild = {
    id: GUILD_ID,
    name: "Test Guild",
    client,
    members: { addRole, removeRole, cache: { get: cachedMember } },
    roles: {
      cache: new Collection(
        roleIds.map((roleId) => [
          roleId,
          {
            id: roleId,
            name: `role-${roleId}`,
            get members() {
              return new Map(
                [...cached]
                  .filter((userId) => roles.get(userId)?.has(roleId))
                  .map((userId) => [userId, {}]),
              );
            },
          },
        ]),
      ),
    },
  };
  client.guilds.cache.set(GUILD_ID, guild);

  return {
    guild: guild as unknown as Guild,
    client: client as unknown as Client,
    channels: client.channels.cache,
    listMembers,
    addRole,
    removeRole,
    /** Everyone wearing the role at Discord, whether in memory or not. */
    holders: (roleId: string) =>
      [...roles]
        .filter(([, held]) => held.has(roleId))
        .map(([userId]) => userId),
    emit,
    leave: (userId: string) => {
      roles.delete(userId);
      cached.delete(userId);
      emit(Events.GuildMemberRemove, { id: userId, guild });
    },
    /** Without the roles they had. discord.js keeps who it saw join. */
    comeBack: (userId: string) => {
      roles.set(userId, new Set());
      cached.add(userId);
    },
  };
}

/** `count` members nobody cares about, to fill pages of the member list. */
export function crowd(count: number): Person[] {
  return Array.from({ length: count }, (_, index) => ({
    id: String(100_000 + index),
  }));
}
