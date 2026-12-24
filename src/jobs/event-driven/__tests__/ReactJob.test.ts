// ============================================================
// ReactJob.test.ts — half an hour of the flag role per reaction
// ============================================================

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { MessageReaction, User } from "discord.js";
import {
  makeFakeGuild,
  networkError,
} from "#root/jobs/__tests__/support/fakeGuild.ts";

const FLAG = "44";
const MINUTE = 60_000;
vi.mock("#root/config.ts", () => ({
  default: {
    GUILD_ID_PRIMARY: "609471635308937237",
    ROLE_ID_FLAG: "44",
    EMOJI_ID_FLAG: "55",
  },
}));

const flagReaction = { emoji: { id: "55" } } as MessageReaction;

type Job = typeof import("#root/jobs/event-driven/ReactJob.ts");
let job: Job;
// The first load can take longer than a hook may on a busy machine.
await import("#root/jobs/event-driven/ReactJob.ts");

/** A fresh process, over the same guild. */
async function restart() {
  vi.resetModules();
  job = await import("#root/jobs/event-driven/ReactJob.ts");
}

beforeEach(async () => {
  vi.useFakeTimers({ now: new Date("2026-12-24T10:00:00Z") });
  vi.spyOn(console, "error").mockImplementation(() => {});
  await restart();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function react(scene: ReturnType<typeof makeFakeGuild>, userId: string) {
  return job.default.processJob(scene.client, flagReaction, {
    id: userId,
  } as User);
}

describe("ReactJob", () => {
  it("counts the half hour from the last flag, not the first", async () => {
    const scene = makeFakeGuild({ people: [{ id: "1" }], roleIds: [FLAG] });
    await react(scene, "1");
    vi.advanceTimersByTime(25 * MINUTE);
    await react(scene, "1");
    vi.advanceTimersByTime(10 * MINUTE);
    await job.clearReactors(scene.client);
    expect(scene.holders(FLAG)).toEqual(["1"]);
    vi.advanceTimersByTime(21 * MINUTE);
    await job.clearReactors(scene.client);
    expect(scene.holders(FLAG)).toEqual([]);
  });

  it("takes the role from a forgotten holder half an hour after noticing them", async () => {
    const scene = makeFakeGuild({
      people: [{ id: "1", roleIds: [FLAG] }],
      roleIds: [FLAG],
    });
    await job.clearReactors(scene.client);
    vi.advanceTimersByTime(29 * MINUTE);
    await job.clearReactors(scene.client);
    expect(scene.holders(FLAG)).toEqual(["1"]);
    vi.advanceTimersByTime(2 * MINUTE);
    await job.clearReactors(scene.client);
    expect(scene.holders(FLAG)).toEqual([]);
  });

  it("keeps a renewed role for half an hour when a restart follows at once", async () => {
    const scene = makeFakeGuild({ people: [{ id: "1" }], roleIds: [FLAG] });
    await react(scene, "1");
    vi.advanceTimersByTime(29 * MINUTE);
    await react(scene, "1");
    await restart();
    await job.clearReactors(scene.client);
    vi.advanceTimersByTime(29 * MINUTE);
    await job.clearReactors(scene.client);
    expect(scene.holders(FLAG)).toEqual(["1"]);
    vi.advanceTimersByTime(2 * MINUTE);
    await job.clearReactors(scene.client);
    expect(scene.holders(FLAG)).toEqual([]);
  });

  it("starts no second half hour when the member list could not be read before", async () => {
    const scene = makeFakeGuild({ people: [{ id: "1" }], roleIds: [FLAG] });
    const giveRole = scene.addRole.getMockImplementation()!;
    scene.addRole.mockImplementationOnce(async (request) => {
      await giveRole(request);
      throw networkError(); // given, but the bot never hears of it
    });
    scene.listMembers.mockRejectedValueOnce(networkError());
    await react(scene, "1");
    vi.advanceTimersByTime(31 * MINUTE);
    await job.clearReactors(scene.client);
    expect(scene.holders(FLAG)).toEqual(["1"]);
    vi.advanceTimersByTime(10 * MINUTE);
    await job.clearReactors(scene.client);
    expect(scene.holders(FLAG)).toEqual([]);
  });

  it("gives the role again to someone who reacts while it is being taken", async () => {
    const scene = makeFakeGuild({ people: [{ id: "1" }], roleIds: [FLAG] });
    await react(scene, "1");
    vi.advanceTimersByTime(31 * MINUTE);
    const takeRole = scene.removeRole.getMockImplementation()!;
    scene.removeRole.mockImplementationOnce(async (request) => {
      await react(scene, "1");
      return takeRole(request);
    });
    await job.clearReactors(scene.client);
    expect(scene.holders(FLAG)).toEqual(["1"]);
    vi.advanceTimersByTime(31 * MINUTE);
    await job.clearReactors(scene.client);
    expect(scene.holders(FLAG)).toEqual([]);
  });

  it("goes on to the next member, and is still scheduled, when Discord fails", async () => {
    const scene = makeFakeGuild({
      people: [
        { id: "1", roleIds: [FLAG] },
        { id: "2", roleIds: [FLAG] },
      ],
      roleIds: [FLAG],
    });
    scene.removeRole.mockRejectedValueOnce(networkError());
    await job.default.startJob(scene.client);
    await vi.advanceTimersByTimeAsync(31 * MINUTE);
    expect(scene.holders(FLAG)).toEqual(["1"]);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(scene.holders(FLAG)).toEqual([]);
  });
});
