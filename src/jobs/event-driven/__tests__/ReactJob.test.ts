// ============================================================
// ReactJob.test.ts — half an hour of the flag role per reaction
// ============================================================

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { MessageReaction, User } from "discord.js";
import type { MongoClient } from "mongodb";
import {
  makeFakeGuild,
  networkError,
} from "#root/jobs/__tests__/support/fakeGuild.ts";
import { createFakeDb } from "#root/services/__tests__/support/fakeMongo.ts";

const FLAG = "44";
const MINUTE = 60_000;
vi.mock("#root/config.ts", () => ({
  default: {
    GUILD_ID_PRIMARY: "609471635308937237",
    ROLE_ID_FLAG: "44",
    EMOJI_ID_FLAG: "55",
  },
}));

const db = createFakeDb();
const mongo = { db: () => db } as unknown as MongoClient;
const flagReaction = { emoji: { id: "55" } } as MessageReaction;

type Job = typeof import("#root/jobs/event-driven/ReactJob.ts");
let job: Job;
/** A fresh process over the same database and the same guild. */
async function restart() {
  vi.resetModules();
  job = await import("#root/jobs/event-driven/ReactJob.ts");
}

beforeEach(async () => {
  vi.useFakeTimers({ now: new Date("2026-12-24T10:00:00Z") });
  vi.spyOn(console, "error").mockImplementation(() => {});
  db.reset();
  await restart();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function react(scene: ReturnType<typeof makeFakeGuild>, userId: string) {
  return job.default.processJob(scene.client, mongo, flagReaction, {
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
    await job.clearReactors(scene.client, mongo);
    expect(scene.holders(FLAG)).toEqual(["1"]);
    vi.advanceTimersByTime(21 * MINUTE);
    await job.clearReactors(scene.client, mongo);
    expect(scene.holders(FLAG)).toEqual([]);
  });

  it("takes the role from a forgotten holder half an hour after noticing them", async () => {
    const scene = makeFakeGuild({
      people: [{ id: "1", roleIds: [FLAG] }],
      roleIds: [FLAG],
    });
    await job.clearReactors(scene.client, mongo);
    expect(scene.holders(FLAG)).toEqual(["1"]);
    vi.advanceTimersByTime(20 * MINUTE);
    await restart(); // the half hour does not start over
    await job.clearReactors(scene.client, mongo);
    vi.advanceTimersByTime(11 * MINUTE);
    await job.clearReactors(scene.client, mongo);
    expect(scene.holders(FLAG)).toEqual([]);
  });

  it("leaves a new role alone when a restart follows its failed write at once", async () => {
    const scene = makeFakeGuild({ people: [{ id: "1" }], roleIds: [FLAG] });
    vi.spyOn(db.collection("BotState"), "updateOne").mockRejectedValueOnce(
      new Error("mongo down"),
    );
    await react(scene, "1");
    await restart();
    await job.clearReactors(scene.client, mongo);
    vi.advanceTimersByTime(29 * MINUTE);
    await job.clearReactors(scene.client, mongo);
    expect(scene.holders(FLAG)).toEqual(["1"]);
    vi.advanceTimersByTime(2 * MINUTE);
    await job.clearReactors(scene.client, mongo);
    expect(scene.holders(FLAG)).toEqual([]);
  });

  it("lets a recent flag live out its half hour across a restart", async () => {
    const scene = makeFakeGuild({ people: [{ id: "1" }], roleIds: [FLAG] });
    await react(scene, "1");
    vi.advanceTimersByTime(10 * MINUTE);
    await restart();
    await job.clearReactors(scene.client, mongo);
    expect(scene.holders(FLAG)).toEqual(["1"]);
    vi.advanceTimersByTime(21 * MINUTE);
    await job.clearReactors(scene.client, mongo);
    expect(scene.holders(FLAG)).toEqual([]);
    expect(db.collection("BotState").documents[0].lastFlagAt).toEqual({});
  });

  it("keeps the half hour across a restart though the first write failed", async () => {
    const scene = makeFakeGuild({ people: [{ id: "1" }], roleIds: [FLAG] });
    vi.spyOn(db.collection("BotState"), "updateOne").mockRejectedValueOnce(
      new Error("mongo down"),
    );
    await react(scene, "1");
    vi.advanceTimersByTime(MINUTE);
    await job.clearReactors(scene.client, mongo);
    vi.advanceTimersByTime(9 * MINUTE);
    await restart();
    await job.clearReactors(scene.client, mongo);
    expect(scene.holders(FLAG)).toEqual(["1"]);
    vi.advanceTimersByTime(21 * MINUTE);
    await job.clearReactors(scene.client, mongo);
    expect(scene.holders(FLAG)).toEqual([]);
  });

  it("has the time stored by when the role is given", async () => {
    const scene = makeFakeGuild({ people: [{ id: "1" }], roleIds: [FLAG] });
    let stored: unknown;
    scene.addRole.mockImplementationOnce(async () => {
      stored = db.collection("BotState").documents[0]?.lastFlagAt;
    });
    await react(scene, "1");
    expect(stored).toEqual({ 1: Date.now() });
  });

  it("takes nothing while the stored times cannot be read", async () => {
    const scene = makeFakeGuild({
      people: [{ id: "1", roleIds: [FLAG] }],
      roleIds: [FLAG],
    });
    vi.spyOn(db.collection("BotState"), "findOne").mockRejectedValueOnce(
      new Error("mongo down"),
    );
    await expect(job.clearReactors(scene.client, mongo)).rejects.toThrow();
    expect(scene.holders(FLAG)).toEqual(["1"]);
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
    await job.default.startJob(scene.client, mongo);
    await vi.advanceTimersByTimeAsync(31 * MINUTE);
    expect(scene.holders(FLAG)).toEqual(["1"]);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(scene.holders(FLAG)).toEqual([]);
  });
});
