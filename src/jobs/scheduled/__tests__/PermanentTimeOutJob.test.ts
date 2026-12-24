// ============================================================
// PermanentTimeOutJob.test.ts — listed means timed out, always, and
// taken off the list means free to talk, unless a moderator said otherwise
// ============================================================

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { DiscordAPIError } from "discord.js";
import type { Client, GuildMember } from "discord.js";
import {
  discordError,
  networkError,
} from "#root/jobs/__tests__/support/fakeGuild.ts";
import { createFakeDb } from "#root/services/__tests__/support/fakeMongo.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const listed: string[] = [];
const db = createFakeDb();
vi.mock("#root/services/MongoService.ts", () => ({
  default: { getDb: () => db },
}));
vi.mock("#root/config.ts", () => ({ default: { GUILD_ID_PRIMARY: "g" } }));
vi.mock("#root/services/BotSettingsService.ts", () => ({
  default: { get: () => listed },
}));
vi.mock("#root/services/DiscordUtilityService.ts", () => ({
  default: {
    getGuildById: (client: Client, id: string) => client.guilds.cache.get(id),
    getUserFromClientAndId: async () => null,
  },
}));
vi.mock("#root/formatters/LogFormatter.ts", () => ({
  default: {
    memberTimedOut: () => [],
    memberTimeOutError: () => [],
    memberNotFound: () => [],
    userNotFound: () => [],
  },
}));

let job: typeof import("#root/jobs/scheduled/PermanentTimeOutJob.ts").default;

/** A new process: nothing remembered, the same database and Discord. */
async function restart() {
  vi.clearAllTimers();
  vi.resetModules();
  ({ default: job } =
    await import("#root/jobs/scheduled/PermanentTimeOutJob.ts"));
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  listed.length = 0;
  db.reset();
  await restart();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeScene(present: string[]) {
  /** When each member may talk again, as Discord has it. */
  const mutedUntil = new Map<string, number>();
  const timeout = vi.fn(async (userId: string, until: number | null) => {
    if (until === null) mutedUntil.delete(userId);
    else mutedUntil.set(userId, until);
  });
  const memberOf = (id: string) => ({
    id,
    guild,
    communicationDisabledUntilTimestamp: mutedUntil.get(id) ?? null,
    disableCommunicationUntil: async (until: number | null) => {
      if (!present.includes(id)) throw discordError(10007, "Unknown Member");
      await timeout(id, until);
      return memberOf(id);
    },
  });
  const guild = {
    members: {
      fetch: vi.fn(async (query: string | { user: string }) => {
        const id = typeof query === "string" ? query : query.user;
        if (!present.includes(id)) throw discordError(10007, "Unknown Member");
        return memberOf(id);
      }),
    },
  };
  const client = {
    guilds: { cache: new Map([["g", guild]]) },
  } as unknown as Client;
  const join = (id: string) => {
    present.push(id);
    return job.applyOnJoin(client, { id, guild } as unknown as GuildMember);
  };
  const leave = (id: string) => present.splice(present.indexOf(id), 1);
  return { client, timeout, mutedUntil, join, leave, guild };
}

describe("PermanentTimeOutJob", () => {
  it("renews each timeout before it runs out, and not every minute", async () => {
    listed.push("1");
    const { client, timeout } = makeScene(["1"]);
    await job.startJob(client);
    await vi.advanceTimersByTimeAsync(166 * HOUR);
    expect(timeout).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1.5 * HOUR);
    expect(timeout).toHaveBeenCalledTimes(2);
  });

  it("applies an id added to the list within a minute", async () => {
    const { client, mutedUntil } = makeScene(["1"]);
    await job.startJob(client);
    await vi.advanceTimersByTimeAsync(HOUR);
    listed.push("1");
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect([...mutedUntil.keys()]).toEqual(["1"]);
  });

  it("times out a listed member who comes back, and nobody else", async () => {
    listed.push("1");
    const { client, timeout, mutedUntil, join } = makeScene([]);
    await job.startJob(client);
    await vi.advanceTimersByTimeAsync(HOUR);
    await join("2");
    expect(timeout).not.toHaveBeenCalled();
    await join("1");
    expect([...mutedUntil.keys()]).toEqual(["1"]);
  });

  it("tries again soon when Discord could not be reached", async () => {
    listed.push("1");
    const { client, timeout } = makeScene(["1"]);
    timeout.mockRejectedValueOnce(networkError());
    await job.startJob(client);
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    expect(timeout).toHaveBeenCalledTimes(2);
  });

  it("tries again soon when Discord refused, for as long as it refuses", async () => {
    listed.push("1");
    const { client, timeout, mutedUntil } = makeScene(["1"]);
    timeout.mockRejectedValueOnce(discordError(50013, "Missing Permissions"));
    timeout.mockRejectedValueOnce(discordError(50013, "Missing Permissions"));
    await job.startJob(client);
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    expect(mutedUntil.size).toBe(0);
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    expect([...mutedUntil.keys()]).toEqual(["1"]);
  });

  it("times people out while the database is away", async () => {
    listed.push("1");
    const { client, mutedUntil } = makeScene(["1"]);
    const read = vi
      .spyOn(db.collection("BotState"), "findOne")
      .mockRejectedValue(new Error("mongo down"));
    await job.startJob(client);
    await vi.advanceTimersByTimeAsync(0);
    expect([...mutedUntil.keys()]).toEqual(["1"]);

    read.mockRestore();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(db.collection("BotState").documents).toEqual([
      { _id: "permanentTimeouts", until: { 1: [mutedUntil.get("1")] } },
    ]);
  });
});

describe("PermanentTimeOutJob when someone is taken off the list", () => {
  async function timedOut() {
    listed.push("1");
    const scene = makeScene(["1"]);
    await job.startJob(scene.client);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(scene.mutedUntil.has("1")).toBe(true);
    return scene;
  }

  it("lifts the timeout it renewed a moment ago", async () => {
    const { mutedUntil } = await timedOut();
    await vi.advanceTimersByTimeAsync(167 * HOUR);
    listed.length = 0;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(mutedUntil.size).toBe(0);
    expect(db.collection("BotState").documents[0].until).toEqual({});
  });

  it("lifts the timeout when the removal is only seen after a restart", async () => {
    const { client, mutedUntil } = await timedOut();
    await restart();
    listed.length = 0;
    await job.startJob(client);
    await vi.advanceTimersByTimeAsync(0);
    expect(mutedUntil.size).toBe(0);
  });

  it("lifts a timeout whose answer never came, after a restart too", async () => {
    listed.push("1");
    const { client, mutedUntil, timeout } = makeScene(["1"]);
    timeout.mockImplementationOnce(async (userId, until) => {
      mutedUntil.set(userId, until!);
      throw networkError();
    });
    await job.startJob(client);
    await vi.advanceTimersByTimeAsync(0);
    expect(mutedUntil.size).toBe(1);
    await restart();
    listed.length = 0;
    await job.startJob(client);
    await vi.advanceTimersByTimeAsync(0);
    expect(mutedUntil.size).toBe(0);
  });

  it("lifts the timeout it gave before Discord refused to renew it", async () => {
    const { client, mutedUntil, timeout } = await timedOut();
    await restart();
    timeout.mockRejectedValueOnce(
      new DiscordAPIError(
        { code: 50013, message: "Missing Permissions" },
        50013,
        403,
        "PATCH",
        "u",
        {},
      ),
    );
    await job.startJob(client);
    await vi.waitFor(() => expect(timeout).toHaveBeenCalledTimes(2));
    listed.length = 0;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(mutedUntil.size).toBe(0);
  });

  it("leaves a timeout a moderator set since", async () => {
    const { mutedUntil, timeout } = await timedOut();
    const byModerator = Date.now() + 28 * 24 * HOUR;
    mutedUntil.set("1", byModerator);
    timeout.mockClear();
    listed.length = 0;
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(mutedUntil.get("1")).toBe(byModerator);
    expect(timeout).not.toHaveBeenCalled();
  });

  it("tries again soon when the timeout could not be lifted", async () => {
    const { mutedUntil, timeout } = await timedOut();
    timeout.mockRejectedValueOnce(networkError());
    listed.length = 0;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(mutedUntil.size).toBe(1);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(mutedUntil.size).toBe(0);
  });

  it("lifts the timeout of someone who was away when they come back", async () => {
    const { mutedUntil, join, leave, guild } = await timedOut();
    leave("1");
    listed.length = 0;
    guild.members.fetch.mockClear();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(guild.members.fetch).toHaveBeenCalledTimes(1);
    await join("1");
    expect(mutedUntil.size).toBe(0);
  });
});
