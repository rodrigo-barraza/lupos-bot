// ============================================================
// PermanentTimeOutJob.test.ts — listed means timed out, always
// ============================================================

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Client, GuildMember } from "discord.js";
import {
  discordError,
  networkError,
} from "#root/jobs/__tests__/support/fakeGuild.ts";

const HOUR = 60 * 60_000;
const listed: string[] = [];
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

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  listed.length = 0;
  ({ default: job } =
    await import("#root/jobs/scheduled/PermanentTimeOutJob.ts"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeScene(present: string[]) {
  const timeout = vi.fn(async (_userId: string) => {});
  const guild = {
    members: {
      fetch: vi.fn(async (id: string) => {
        if (!present.includes(id)) throw discordError(10007, "Unknown Member");
        return { id, guild, timeout: () => timeout(id) };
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
  return { client, timeout, join };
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
    const { client, timeout } = makeScene(["1"]);
    await job.startJob(client);
    await vi.advanceTimersByTimeAsync(HOUR);
    listed.push("1");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(timeout).toHaveBeenCalledExactlyOnceWith("1");
  });

  it("times out a listed member who comes back, and nobody else", async () => {
    listed.push("1");
    const { client, timeout, join } = makeScene([]);
    await job.startJob(client);
    await vi.advanceTimersByTimeAsync(HOUR);
    await join("2");
    expect(timeout).not.toHaveBeenCalled();
    await join("1");
    expect(timeout).toHaveBeenCalledExactlyOnceWith("1");
  });

  it("tries again soon when Discord could not be reached", async () => {
    listed.push("1");
    const { client, timeout } = makeScene(["1"]);
    timeout.mockRejectedValueOnce(networkError());
    await job.startJob(client);
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    expect(timeout).toHaveBeenCalledTimes(2);
  });
});
