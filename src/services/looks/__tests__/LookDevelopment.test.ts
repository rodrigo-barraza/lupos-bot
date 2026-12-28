// The nightly change: what it takes for him to change a look himself, and
// that sixty nights of it stay within the limits.

import {
  askAboutLooks,
  CHANNEL_ID,
  DAY,
  GUILD_ID,
  keepLook,
  kept,
  lookOf,
  MARIN,
  NOW,
  server,
  trait,
  VESPER,
  YAMZ,
} from "./support/lookScene.ts";

import { erased, LOOK_LIMITS } from "#root/services/looks/LookRecord.ts";

const { developLooks } = await import("../LookDevelopment.ts");
const { tidyLooks } = await import("../LookUpkeep.ts");
const { updateLook } = await import("../LookStore.ts");

let nextMessageId = 1;
const remarked = (authorId: string, remark: string, at = NOW) =>
  kept("PersonLookObservations").documents.push({
    guildId: GUILD_ID,
    aboutUserId: VESPER,
    authorId,
    messageId: `m${nextMessageId++}`,
    channelId: CHANNEL_ID,
    remark,
    saidAt: new Date(at),
    createdAt: new Date(at),
    consideredAt: null,
  });

const goblin = {
  part: "body",
  look: "a small goblin",
  effect: "replaces",
  because: [1, 2],
  invented: false,
};

/** The model proposes this change; the check finds nothing wrong with it. */
const proposes = (change: unknown, seen: unknown[] = []) =>
  askAboutLooks.mockImplementation(
    async ({ instructions }: { instructions: string }) =>
      instructions.startsWith("You are Lupos")
        ? { change, seen }
        : { problem: "none" },
  );

const texts = () => lookOf(VESPER)?.traits.map(({ text }) => text) ?? [];

describe("a night", () => {
  it("takes up what two people said", async () => {
    remarked(YAMZ, "a goblin");
    remarked(MARIN, "goblin energy");
    proposes(goblin);
    await developLooks(GUILD_ID);
    expect(lookOf(VESPER)?.traits).toMatchObject([
      { text: "a small goblin", origin: "lupos", invented: false },
    ]);
    askAboutLooks.mockClear();
    await developLooks(GUILD_ID);
    expect(askAboutLooks).not.toHaveBeenCalled();
  });

  it("leaves what only one person said, unless it is the person", async () => {
    remarked(YAMZ, "a goblin");
    remarked(YAMZ, "such a goblin");
    proposes(goblin);
    await developLooks(GUILD_ID);
    expect(texts()).toEqual([]);
    remarked(VESPER, "I'm a goblin today", NOW + 1000);
    proposes({ ...goblin, because: [1] });
    await developLooks(GUILD_ID);
    expect(texts()).toEqual(["a small goblin"]);
  });

  it("touches nothing they set, told lately, locked or struck", async () => {
    const say = () => {
      remarked(YAMZ, "a goblin");
      remarked(MARIN, "a goblin");
    };
    proposes(goblin);
    for (const look of [
      { traits: [trait({ part: "body", text: "mine", held: true })] },
      { traits: [trait({ part: "body", text: "a log", effect: "replaces" })] },
      { traits: [trait({ text: "mine" })], locked: true },
    ]) {
      kept("PersonLooks").documents = [];
      keepLook(VESPER, look);
      say();
      await developLooks(GUILD_ID);
      expect(texts()).toEqual(look.traits.map(({ text }) => text));
    }
    kept("PersonLooks").documents = [];
    keepLook(VESPER, { blocked: ["a goblin"] });
    say();
    askAboutLooks.mockImplementation(
      async ({ instructions }: { instructions: string }) =>
        instructions.startsWith("You are Lupos")
          ? { change: goblin, seen: [] }
          : { problem: "none", repeats: 1 },
    );
    await developLooks(GUILD_ID);
    expect(texts()).toEqual([]);
  });

  it("dates a trait by its last mention, and only one that was mentioned", async () => {
    const old = new Date(NOW - 50 * DAY);
    const lastSeenAt = () => lookOf(VESPER)?.traits[0].lastSeenAt;
    keepLook(VESPER, {
      traits: [trait({ origin: "lupos", by: null, lastSeenAt: old })],
    });
    remarked(YAMZ, "nice mohawk", NOW - 3 * DAY);
    proposes(null, [1, { trait: 1, remarks: [] }, { trait: 1, remarks: [4] }]);
    await developLooks(GUILD_ID);
    expect(lastSeenAt()).toEqual(old);
    remarked(MARIN, "that mohawk again", NOW - 2 * DAY);
    proposes(null, [{ trait: 1, remarks: [1, 2] }]);
    await developLooks(GUILD_ID);
    expect(lastSeenAt()).toEqual(new Date(NOW - 2 * DAY));
  });

  it("weighs every remark in time, the oldest first", async () => {
    for (let count = 0; count < 35; count++) {
      remarked(YAMZ, `remark ${count}`, NOW + count);
    }
    proposes(null);
    const waiting = () =>
      kept("PersonLookObservations")
        .documents.filter(({ consideredAt }) => !consideredAt)
        .map(({ remark }) => remark);
    await developLooks(GUILD_ID);
    expect(waiting()).toEqual([30, 31, 32, 33, 34].map((n) => `remark ${n}`));
    await developLooks(GUILD_ID);
    expect(waiting()).toEqual([]);
  });

  it("lets go of a change when the look is erased while he thinks", async () => {
    remarked(YAMZ, "a goblin");
    remarked(MARIN, "a goblin");
    askAboutLooks.mockImplementation(
      async ({ instructions }: { instructions: string }) => {
        if (!instructions.startsWith("You are Lupos")) {
          return { problem: "none" };
        }
        vi.setSystemTime(NOW + 1000);
        await updateLook(GUILD_ID, VESPER, (look) => erased(look, null));
        return { change: goblin, seen: [] };
      },
    );
    await developLooks(GUILD_ID);
    expect(texts()).toEqual([]);
  });

  it("waits for another night when the model has no answer", async () => {
    remarked(YAMZ, "a goblin");
    askAboutLooks.mockResolvedValue(null);
    await developLooks(GUILD_ID);
    expect(kept("PersonLookObservations").documents[0].consideredAt).toBeNull();
  });
});

describe("sixty nights", () => {
  it("stay within the limits, and what nobody repeats is gone in the end", async () => {
    const { client } = server();
    keepLook(VESPER, {
      traits: [trait({ part: "hair", text: "their own braids", held: true })],
    });
    const parts = ["body", "face", "hair", "clothes", "extras"];
    for (let night = 0; night < 60; night++) {
      const now = NOW + night * DAY;
      vi.setSystemTime(now);
      remarked(YAMZ, `remark ${night}`, now);
      remarked(MARIN, `also ${night}`, now);
      proposes({
        part: parts[night % parts.length],
        look: `idea ${night}`,
        effect: night % 2 ? "replaces" : "adds",
        because: [1, 2],
        invented: night % 3 === 0,
      });
      await tidyLooks(client, now);
      await developLooks(GUILD_ID, new Date(now));
      const traits = lookOf(VESPER)?.traits ?? [];
      const count = (part: string) =>
        traits.filter((each) => each.part === part).length;
      expect(count("extras")).toBeLessThanOrEqual(LOOK_LIMITS.extras);
      for (const part of parts.slice(0, 4)) {
        expect(count(part)).toBeLessThanOrEqual(1);
      }
      expect(
        traits.filter(({ invented }) => invented).length,
      ).toBeLessThanOrEqual(LOOK_LIMITS.inventions);
      expect(texts()).toContain("their own braids");
    }
    expect(texts().length).toBeGreaterThan(3);
    await tidyLooks(client, NOW + (60 + 91) * DAY);
    expect(texts()).toEqual(["their own braids"]);
  });
});
