// ============================================================
// ActivityRoleAssignmentJob.test.ts — one yapper, one reactor
// ============================================================

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Collection } from "discord.js";
import {
  makeFakeGuild,
  networkError,
} from "#root/jobs/__tests__/support/fakeGuild.ts";
import type { Person } from "#root/jobs/__tests__/support/fakeGuild.ts";

const YAPPER = "11";
const REACTOR = "22";
const CHANNEL_ID = "33";
const NOW = Date.parse("2026-12-24T10:00:00Z");
const MINUTE = 60_000;

let job: typeof import("#root/jobs/scheduled/ActivityRoleAssignmentJob.ts");

beforeEach(async () => {
  vi.resetModules(); // who holds what is remembered per process
  vi.useFakeTimers({ now: NOW });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  job = await import("#root/jobs/scheduled/ActivityRoleAssignmentJob.ts");
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A message as minutes ago and author, with the people behind each emoji. */
function makeMessage(
  id: number,
  minutesAgo: number,
  authorId: string,
  reactions: Record<string, string[]> = {},
) {
  const byEmoji = Object.entries(reactions).map(([emoji, userIds]) => {
    const reaction = {
      emoji: { identifier: emoji },
      count: userIds.length,
      users: {
        fetch: vi.fn(
          async () =>
            new Map(userIds.map((userId) => [userId, { id: userId }])),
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
});

describe("startJob", () => {
  it("is still scheduled after a first run without network", async () => {
    const scene = makeScene([makeMessage(1, 5, "1")], [{ id: "1" }]);
    scene.channel.messages.fetch.mockRejectedValueOnce(networkError());
    await job.default.startJob({
      client: scene.client,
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
      primaryChannelId: CHANNEL_ID,
      roleIdYapper: YAPPER,
      roleIdReactor: REACTOR,
      periodMinutes: 60,
    });
    await vi.advanceTimersByTimeAsync(0);
    const listeners = new Map(vi.mocked(scene.client.on).mock.calls as never);
    // One person swapped for another: the count stays the same.
    (listeners.get("messageReactionRemove") as (reaction: object) => void)({
      message: { id: "1" },
    });
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(
      message.reactions.cache.get("fire")!.users.fetch,
    ).toHaveBeenCalledTimes(2);
  });
});
