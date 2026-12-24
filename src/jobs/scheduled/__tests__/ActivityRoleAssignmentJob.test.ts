// ============================================================
// ActivityRoleAssignmentJob.test.ts — one yapper, one reactor
// ============================================================

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Collection, Events, ReactionType } from "discord.js";
import type { MongoClient } from "mongodb";
import {
  makeFakeGuild,
  networkError,
} from "#root/jobs/__tests__/support/fakeGuild.ts";
import type { Person } from "#root/jobs/__tests__/support/fakeGuild.ts";
import { createFakeDb } from "#root/services/__tests__/support/fakeMongo.ts";

const YAPPER = "11";
const REACTOR = "22";
const CHANNEL_ID = "33";
const NOW = Date.parse("2026-12-24T10:00:00Z");
const MINUTE = 60_000;
const db = createFakeDb();
const mongo = { db: () => db } as unknown as MongoClient;

let job: typeof import("#root/jobs/scheduled/ActivityRoleAssignmentJob.ts");

// The first load can take longer than a hook may on a busy machine.
await import("#root/jobs/scheduled/ActivityRoleAssignmentJob.ts");

beforeEach(async () => {
  vi.resetModules(); // who holds what is remembered per process
  db.reset();
  vi.useFakeTimers({ now: NOW });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  job = await import("#root/jobs/scheduled/ActivityRoleAssignmentJob.ts");
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/**
 * A message as minutes ago and author, with the people behind each emoji:
 * those who reacted, and those who used a super reaction.
 */
function makeMessage(
  id: number,
  minutesAgo: number,
  authorId: string,
  reactions: Record<string, string[]> = {},
  superReactions: Record<string, string[]> = {},
) {
  const emojis = new Set([
    ...Object.keys(reactions),
    ...Object.keys(superReactions),
  ]);
  const byEmoji = [...emojis].map((emoji) => {
    const normal = reactions[emoji] ?? [];
    const burst = superReactions[emoji] ?? [];
    const reaction = {
      emoji: { identifier: emoji },
      count: normal.length + burst.length,
      countDetails: { normal: normal.length, burst: burst.length },
      users: {
        // One page of one kind of reaction, lowest id first, like Discord.
        fetch: vi.fn(
          async ({
            type = ReactionType.Normal,
            limit = 100,
            after = "0",
          }: { type?: number; limit?: number; after?: string } = {}) => {
            const page = (type === ReactionType.Burst ? burst : normal)
              .filter((userId) => Number(userId) > Number(after))
              .sort((a, b) => Number(a) - Number(b))
              .slice(0, limit);
            return new Collection(
              page.map((userId) => [userId, { id: userId }]),
            );
          },
        ),
      },
    };
    return [emoji, reaction] as const;
  });
  return {
    id: String(id),
    createdTimestamp: NOW - minutesAgo * MINUTE,
    author: { id: authorId, bot: authorId === "bot" },
    reactions: { cache: new Map(byEmoji) },
  };
}
type FakeMessage = ReturnType<typeof makeMessage>;

function makeScene(messages: FakeMessage[], people: Person[]) {
  const scene = makeFakeGuild({ people, roleIds: [YAPPER, REACTOR] });
  const channel = {
    guild: scene.guild,
    messages: {
      // Newest first, like Discord.
      fetch: vi.fn(
        async ({ limit, before }: { limit: number; before?: string }) => {
          const sorted = [...channel.all].sort(
            (a, b) => Number(b.id) - Number(a.id),
          );
          const older = before
            ? sorted.filter((message) => Number(message.id) < Number(before))
            : sorted;
          return new Collection(older.slice(0, limit).map((m) => [m.id, m]));
        },
      ),
    },
    all: messages,
  };
  scene.channels.set(CHANNEL_ID, channel);
  const run = () =>
    job.assignActivityRoles({
      client: scene.client,
      mongo,
      primaryChannelId: CHANNEL_ID,
      roleIdYapper: YAPPER,
      roleIdReactor: REACTOR,
      periodMinutes: 60,
    });
  return { ...scene, channel, run };
}

describe("pickTop", () => {
  it("leaves a tie with the holder, and otherwise with whoever comes first", () => {
    expect(job.pickTop(["a", "b", "a", "b"], new Set(["b"]))).toBe("b");
    expect(job.pickTop(["a", "b", "a", "b"], new Set())).toBe("a");
    expect(job.pickTop(["a", "b", "a"], new Set(["b"]))).toBe("a");
    expect(job.pickTop([], new Set(["b"]))).toBeUndefined();
  });
});

describe("assignActivityRoles", () => {
  it("takes the role from an old holder who is not in memory", async () => {
    const scene = makeScene(
      [makeMessage(1, 5, "1"), makeMessage(2, 4, "1")],
      [{ id: "1" }, { id: "9", roleIds: [YAPPER, REACTOR] }],
    );
    await scene.run();
    expect(scene.holders(YAPPER)).toEqual(["1"]);
  });

  it("lets the holder of before the restart keep a tie", async () => {
    const scene = makeScene(
      [makeMessage(1, 5, "1"), makeMessage(2, 4, "2")],
      [{ id: "1", roleIds: [YAPPER] }, { id: "2" }],
    );
    await scene.run();
    expect(scene.holders(YAPPER)).toEqual(["1"]);
    expect(scene.addRole).not.toHaveBeenCalled();
  });

  it("stops at the first page that reaches back past the hour", async () => {
    const lastHour = Array.from({ length: 120 }, (_, i) =>
      makeMessage(1000 + i, 50, "1"),
    );
    const older = Array.from({ length: 400 }, (_, i) =>
      makeMessage(i, 90, "2"),
    );
    const scene = makeScene(
      [...older, ...lastHour],
      [{ id: "1" }, { id: "2" }],
    );
    await scene.run();
    expect(scene.channel.messages.fetch).toHaveBeenCalledTimes(2);
    expect(scene.holders(YAPPER)).toEqual(["1"]);
  });

  it("reads a reaction again only when it changed", async () => {
    const message = makeMessage(1, 5, "1", { fire: ["2"], wolf: ["3"] });
    const scene = makeScene([message], [{ id: "1" }, { id: "2" }, { id: "3" }]);
    const fire = message.reactions.cache.get("fire")!;
    const wolf = message.reactions.cache.get("wolf")!;
    await scene.run();
    await scene.run();
    expect(fire.users.fetch).toHaveBeenCalledTimes(1);
    expect(wolf.users.fetch).toHaveBeenCalledTimes(1);

    wolf.count = 2;
    await scene.run();
    expect(fire.users.fetch).toHaveBeenCalledTimes(1);
    expect(wolf.users.fetch).toHaveBeenCalledTimes(2);
  });

  it("still passes the yapper role on when the reactions cannot be read", async () => {
    const message = makeMessage(1, 5, "1", { fire: ["2"] });
    message.reactions.cache
      .get("fire")!
      .users.fetch.mockRejectedValue(networkError());
    const scene = makeScene([message], [{ id: "1" }, { id: "2" }]);
    await expect(scene.run()).rejects.toThrow();
    expect(scene.holders(YAPPER)).toEqual(["1"]);
  });

  it("leaves the role where it is when the top person has left the server", async () => {
    const scene = makeScene(
      [makeMessage(1, 5, "gone"), makeMessage(2, 4, "gone")],
      [{ id: "9", roleIds: [YAPPER] }],
    );
    await scene.run();
    expect(scene.holders(YAPPER)).toEqual(["9"]);
  });

  it("gives the role again to a winner who left and came back without it", async () => {
    const scene = makeScene(
      [makeMessage(1, 5, "1"), makeMessage(2, 4, "1")],
      [{ id: "1" }, { id: "2" }],
    );
    await scene.run();
    scene.leave("1");
    scene.comeBack("1");
    expect(scene.holders(YAPPER)).toEqual([]);
    await scene.run();
    expect(scene.holders(YAPPER)).toEqual(["1"]);
  });

  it("records each handover once, and nothing for a winner who stays", async () => {
    const scene = makeScene(
      [makeMessage(1, 5, "1", { fire: ["2"] })],
      [{ id: "1" }, { id: "2" }, { id: "9", roleIds: [YAPPER] }],
    );
    await scene.run();
    await scene.run();
    expect(db.collection("ActivityRoles").documents).toEqual([
      { userId: "1", roleId: YAPPER, timestamp: new Date(NOW) },
      { userId: "2", roleId: REACTOR, timestamp: new Date(NOW) },
    ]);
  });

  it("passes both roles on when the handover cannot be recorded", async () => {
    const scene = makeScene(
      [makeMessage(1, 5, "1", { fire: ["2"] })],
      [{ id: "1" }, { id: "2" }, { id: "9", roleIds: [YAPPER, REACTOR] }],
    );
    vi.spyOn(db.collection("ActivityRoles"), "insertOne").mockRejectedValue(
      new Error("mongo down"),
    );
    await scene.run();
    expect(scene.holders(YAPPER)).toEqual(["1"]);
    expect(scene.holders(REACTOR)).toEqual(["2"]);
  });

  it("counts reactors past the first hundred, and super reactions", async () => {
    // 5000 leads by 4 to 3, and has 2 as soon as either kind is missed.
    const hundred = Array.from({ length: 100 }, (_, i) => String(1000 + i));
    const crowded = { fire: [...hundred, "5000"] };
    const scene = makeScene(
      [
        makeMessage(1, 5, "1", crowded),
        makeMessage(2, 4, "1", crowded),
        makeMessage(3, 3, "1", { wolf: ["1000"] }, { moon: ["5000"] }),
        makeMessage(4, 2, "1", {}, { moon: ["5000"] }),
      ],
      [{ id: "1" }, { id: "1000" }, { id: "5000" }],
    );
    await scene.run();
    expect(scene.holders(REACTOR)).toEqual(["5000"]);
  });

  it("counts someone once for a normal and a super reaction of one emoji", async () => {
    const scene = makeScene(
      [
        makeMessage(1, 5, "1", { fire: ["3", "2"] }, { fire: ["2"] }),
        makeMessage(2, 4, "1", { fire: ["3"] }),
        makeMessage(3, 3, "1", { wolf: ["2"], moon: ["3"] }),
      ],
      [{ id: "1" }, { id: "2" }, { id: "3" }],
    );
    await scene.run();
    expect(scene.holders(REACTOR)).toEqual(["3"]);
  });

  it("does not keep the first page when the second could not be read", async () => {
    const reactors = Array.from({ length: 150 }, (_, i) => String(1000 + i));
    const message = makeMessage(1, 5, "1", { fire: reactors });
    const { fetch } = message.reactions.cache.get("fire")!.users;
    const readPage = fetch.getMockImplementation()!;
    fetch.mockImplementationOnce(readPage);
    fetch.mockRejectedValueOnce(networkError());
    const scene = makeScene([message], [{ id: "1" }, { id: "1000" }]);
    await expect(scene.run()).rejects.toThrow();
    await scene.run();
    expect(fetch).toHaveBeenCalledTimes(4);
  });
});

describe("startJob", () => {
  it("is still scheduled after a first run without network", async () => {
    const scene = makeScene([makeMessage(1, 5, "1")], [{ id: "1" }]);
    scene.channel.messages.fetch.mockRejectedValueOnce(networkError());
    await job.default.startJob({
      client: scene.client,
      mongo,
      primaryChannelId: CHANNEL_ID,
      roleIdYapper: YAPPER,
      roleIdReactor: REACTOR,
      periodMinutes: 60,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(scene.holders(YAPPER)).toEqual([]);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(scene.holders(YAPPER)).toEqual(["1"]);
  });

  it("reads a message's reactions again after one was taken away", async () => {
    const message = makeMessage(1, 5, "1", { fire: ["2"] });
    const scene = makeScene([message], [{ id: "1" }, { id: "2" }]);
    await job.default.startJob({
      client: scene.client,
      mongo,
      primaryChannelId: CHANNEL_ID,
      roleIdYapper: YAPPER,
      roleIdReactor: REACTOR,
      periodMinutes: 60,
    });
    await vi.advanceTimersByTimeAsync(0);
    // One person swapped for another: the count stays the same.
    scene.emit(Events.MessageReactionRemove, { message: { id: "1" } });
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(
      message.reactions.cache.get("fire")!.users.fetch,
    ).toHaveBeenCalledTimes(2);
  });
});
