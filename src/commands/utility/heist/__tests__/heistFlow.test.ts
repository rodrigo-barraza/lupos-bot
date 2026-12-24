import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BOT_ID,
  balance,
  click,
  collection,
  discordFailures,
  discordDelays,
  giveWallet,
  goldSupply,
  lastPosted,
  ledger,
  openHolds,
  playBeforeRestart,
  posted,
  rigRandom,
  runCommand,
  settle,
  startOver,
  wallet,
} from "../../__tests__/support/gameHarness.ts";
import type {
  FakeGuild,
  FakeMember,
  FakeMessage,
} from "../../__tests__/support/gameHarness.ts";
import { HEIST_RIDDLES } from "../riddles.ts";

vi.mock(
  "#root/services/MongoService.ts",
  async () =>
    (await import("../../__tests__/support/gameHarness.ts")).mongoServiceMock,
);

const { executeHeist } = await import("../heistGame.ts");
const { getHeistCooldownRemaining, recoverHeists } =
  await import("../heistPersistence.ts");
const { settleGold } = await import("../../gold/settlement.ts");

const MINUTE = 60_000;
const BUYIN = 20;
const HOARD = 200;
/** Everything in the guild: the hoard and three members with 100g. */
const ALL_GOLD = HOARD + 300;

const snapshots = () => collection("LuposActiveHeists").documents;
const history = () => collection("LuposHeistHistory").documents;
const crewBalances = () => [balance("11"), balance("12"), balance("13")];

let guild: FakeGuild;
let alice: FakeMember;
let bob: FakeMember;
let carol: FakeMember;

/** Alice's lobby, on the table. */
const lobby = () =>
  runCommand(executeHeist, alice, { integers: { buyin: BUYIN } });

/** Alice and Bob's job, with the first stage on the table. */
async function job() {
  const message = await lobby();
  click(bob, message, "join");
  await settle();
  rigRandom();
  click(alice, message, "start");
  await settle();
  return lastPosted();
}

/** The crew member the stage names as being on point. */
function onPoint(stage: FakeMessage) {
  const [id] = stage.allowedMentions!.users!;
  return [alice, bob, carol].find((member) => member.id === id)!;
}

/** The answer to the riddle on the table. */
const answerTo = (stage: FakeMessage) =>
  HEIST_RIDDLES.find(({ riddle }) => stage.content.includes(riddle))!
    .answers[0];

/** Plays a job up to the stage of that name. */
async function jobAt(name: string) {
  await job();
  while (!lastPosted().content.includes(name)) await playStage(true);
  return lastPosted();
}

/** Plays the stage on the table, whichever it is. */
async function playStage(success: boolean) {
  const stage = lastPosted();
  const point = onPoint(stage);
  if (stage.content.includes("THE SNEAK")) {
    if (success) await vi.advanceTimersByTimeAsync(3_500);
    click(point, stage, "sneak");
  } else if (stage.content.includes("THE LOCK")) {
    rigRandom(success ? 0.99 : 0);
    click(point, stage, "lock");
  } else {
    for (let guess = 0; guess < 5; guess++) {
      guild.channel.say(point, success ? answerTo(stage) : "no idea");
    }
  }
  rigRandom();
  await settle();
}

async function playAll(...successes: boolean[]) {
  for (const success of successes) await playStage(success);
}

const restart = () =>
  settleGold("interrupted heists", () => recoverHeists(guild.asClient()));

beforeEach(() => {
  ({ guild, alice, bob, carol } = startOver());
  giveWallet(BOT_ID, HOARD, { hoardSeeded: true });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the lobby", () => {
  it("is one, even when two members call a heist at once", async () => {
    const first = lobby();
    const second = await runCommand(executeHeist, bob);
    expect(second.content).toContain("already underway");
    expect((await first).content).toContain("assembling a crew");
    expect(balance("12")).toBe(100);
  });

  it("can be opened again after one that was refused", async () => {
    wallet("11")!.balance = 5;
    expect((await lobby()).content).toContain("You need");
    wallet("11")!.balance = 100;
    expect((await lobby()).content).toContain("assembling a crew");
  });

  it("returns the host's stake when it cannot be posted", async () => {
    discordFailures.editReply = 1;
    await expect(lobby()).rejects.toThrow();
    expect(balance("11")).toBe(100);
    expect((await lobby()).content).toContain("assembling a crew");
  });

  it("takes one stake from a member who clicks Join twice", async () => {
    const message = await lobby();
    click(bob, message, "join");
    const again = click(bob, message, "join")!;
    await settle();
    expect(again[0]).toMatch(/already being let in/);
    expect(balance("12")).toBe(100 - BUYIN);
    expect(message.content).toContain("Crew (2/6)");
  });

  it("returns the stake of a member who joins as it is called off", async () => {
    const message = await lobby();
    const joining = click(bob, message, "join")!;
    click(alice, message, "cancel");
    await settle();
    expect(joining[0]).toMatch(/left without you.*refunded/);
    expect(crewBalances()).toEqual([100, 100, 100]);
    expect(openHolds()).toEqual([]);
    expect(snapshots()).toEqual([]);
  });

  it("refunds the crew when nobody starts the job", async () => {
    const message = await lobby();
    click(bob, message, "join");
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(message.content).toContain("stakes refunded");
    expect(crewBalances()).toEqual([100, 100, 100]);
  });

  it("refunds the crew when its message is deleted", async () => {
    const message = await lobby();
    await message.delete();
    await settle();
    expect(lastPosted().content).toContain("called off — stakes refunded");
    expect(balance("11")).toBe(100);
  });
});

describe("a heist", () => {
  it("takes a quarter of the hoard for the crew and creates no gold", async () => {
    await job();
    expect(goldSupply()).toBe(ALL_GOLD);
    await playAll(true, true, true);
    expect(balance(BOT_ID)).toBe(150);
    expect(balance("11") + balance("12")).toBe(250);
    expect(goldSupply()).toBe(ALL_GOLD);
    expect(openHolds()).toEqual([]);
    expect(snapshots()).toEqual([]);
    expect(history()).toHaveLength(1);
    expect(lastPosted().content).toContain("HEIST COMPLETE — 3/3");
  });

  it("counts the loot as earned, and the returned stake not", async () => {
    await job();
    await playAll(true, true, true);
    expect(wallet("11")?.lifetimeEarned).toBe(balance("11") - 100);
  });

  it("feeds the hoard with the stakes of a busted crew", async () => {
    await job();
    await playAll(true, false, false);
    expect(balance(BOT_ID)).toBe(HOARD + 2 * BUYIN);
    expect(goldSupply()).toBe(ALL_GOLD);
    expect(openHolds()).toEqual([]);
    expect(alice.timeouts).toEqual([]);
  });

  it("mauls the crew when every stage fails", async () => {
    await job();
    await playAll(false, false, false);
    expect(alice.timeouts).toEqual([MINUTE]);
    expect(bob.timeouts).toEqual([MINUTE]);
    expect(goldSupply()).toBe(ALL_GOLD);
  });

  it("pings only the member on point", async () => {
    const stage = await job();
    expect(stage.allowedMentions?.users).toHaveLength(1);
    expect(stage.content).toContain(`<@${onPoint(stage).id}>, you're on point`);
  });

  it("is called off with a refund when a stage's message is deleted", async () => {
    const stage = await job();
    await stage.delete();
    await settle();
    expect(lastPosted().content).toContain(
      "voided and all stakes are refunded",
    );
    expect(crewBalances()).toEqual([100, 100, 100]);
    expect(balance(BOT_ID)).toBe(HOARD);
    expect(history()).toEqual([]);
    expect((await lobby()).content).toContain("assembling a crew");
  });

  it("is called off with a refund when a stage cannot be posted", async () => {
    const message = await lobby();
    click(bob, message, "join");
    await settle();
    discordFailures.send = 1;
    click(alice, message, "start");
    await settle();
    expect(lastPosted().content).toContain("voided");
    expect(crewBalances()).toEqual([100, 100, 100]);
  });

  it("fails a stage nobody plays, and goes on", async () => {
    await job();
    await vi.advanceTimersByTimeAsync(1.5 * MINUTE);
    expect(posted.at(-2)!.content).toContain("never moved");
    expect(lastPosted().content).toContain("Stage 2/3");
  });

  it("pays once, however often Mongo fails in between", async () => {
    await job();
    await playAll(true, true);
    collection("LuposHeistHistory").fail("insertOne", 2);
    await playStage(true);
    expect(lastPosted().content).toContain("could not change hands yet");
    expect(balance(BOT_ID)).toBe(HOARD);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(balance(BOT_ID)).toBe(150);
    expect(goldSupply()).toBe(ALL_GOLD);
    expect(ledger("heist_refund")).toHaveLength(2);
    expect(history()).toHaveLength(1);
  });
});

describe("the riddle", () => {
  it.each(["delete", "purge"] as const)(
    "voids the heist when a moderator's %s takes it away",
    async (how) => {
      const riddle = await jobAt("THE RIDDLE");
      await riddle[how]();
      await settle();
      expect(lastPosted().content).toContain("voided and all stakes are");
      expect(crewBalances()).toEqual([100, 100, 100]);
      expect(history()).toEqual([]);
      expect(guild.client.eventNames()).toEqual([]);
    },
  );

  it("stops watching for its deletion once it is answered", async () => {
    await jobAt("THE RIDDLE");
    expect(guild.client.eventNames()).toHaveLength(2);
    await playStage(true);
    expect(guild.client.eventNames()).toEqual([]);
  });

  it("counts an answer given in time, however slow Discord is", async () => {
    const riddle = await jobAt("THE RIDDLE");
    discordDelays.set("react", Infinity);
    await vi.advanceTimersByTimeAsync(MINUTE - 1);
    guild.channel.say(onPoint(riddle), answerTo(riddle));
    await vi.advanceTimersByTimeAsync(1);
    expect(riddle.content).toContain("the dream-wolf nods");
  });

  it("reads no more guesses than it promises", async () => {
    const riddle = await jobAt("THE RIDDLE");
    discordDelays.set("react", Infinity);
    const point = onPoint(riddle);
    for (let guess = 0; guess < 5; guess++) guild.channel.say(point, "no idea");
    guild.channel.say(point, answerTo(riddle));
    await settle();
    expect(riddle.content).not.toContain("the dream-wolf nods");
    expect(riddle.collectors.concat(guild.channel.collectors)).toSatisfy(
      (collectors: { ended: boolean }[]) =>
        collectors.every(({ ended }) => ended),
    );
  });
});

describe("a click on a stage", () => {
  it("rolls the lock once when it comes twice", async () => {
    const lock = await jobAt("THE LOCK");
    discordDelays.set("deferUpdate", Infinity);
    rigRandom(0, 0.99);
    click(onPoint(lock), lock, "lock");
    click(onPoint(lock), lock, "lock");
    await settle();
    expect(lock.content).toContain("the pick snaps");
    expect(lock.content).not.toContain("clicks open");
  });

  it("is judged when it is made, not when Discord has answered it", async () => {
    const sneak = await jobAt("THE SNEAK");
    discordDelays.set("deferUpdate", Infinity);
    click(onPoint(sneak), sneak, "sneak");
    await settle();
    expect(sneak.components).toEqual([]);
  });
});

describe("the time between two heists", () => {
  it("runs from a heist whose gold could not change hands yet", async () => {
    await job();
    await playAll(true, true);
    collection("GoldWallets").fail("findOneAndUpdate");
    await playStage(true);
    expect((await lobby()).content).not.toContain("assembling a crew");

    await vi.advanceTimersByTimeAsync(5_000);
    expect(balance(BOT_ID)).toBe(150);
    expect((await lobby()).content).toContain("on high alert");
  });

  it("runs from a heist that a restart left unpaid", async () => {
    await job();
    await playAll(true, true);
    collection("GoldWallets").fail("findOneAndUpdate");
    await playStage(true);
    vi.clearAllTimers();
    expect(await getHeistCooldownRemaining(guild.id)).toBeGreaterThan(0);
  });

  it("runs from a heist that is settled while it is looked up", async () => {
    await playBeforeRestart(async () => {
      await job();
      await playAll(true, true);
      collection("GoldWallets").fail("findOneAndUpdate");
      await playStage(true);
    });
    vi.setSystemTime(snapshots()[0].ending.record.endedAt + MINUTE);
    // The recovery gets through right after the first of the two reads.
    let isSettled = false;
    for (const name of ["LuposActiveHeists", "LuposHeistHistory"]) {
      const store = collection(name);
      const find = store.find.bind(store);
      vi.spyOn(store, "find").mockImplementation((filter) => {
        const cursor = find(filter);
        const { toArray } = cursor;
        cursor.toArray = async () => {
          const found = await toArray();
          if (!isSettled) {
            isSettled = true;
            await restart();
          }
          return found;
        };
        return cursor;
      });
    }
    expect(await getHeistCooldownRemaining(guild.id)).toBeGreaterThan(0);
    expect(history()).toHaveLength(1);
  });

  it("opens no lobby when nobody can say how long it has been", async () => {
    collection("LuposHeistHistory").fail("find");
    expect((await lobby()).content).toContain("can't tell how long ago");
    expect(balance("11")).toBe(100);
    expect((await lobby()).content).toContain("assembling a crew");
  });
});

describe("a mauled crew", () => {
  it("is offered no ransom for a moderator's timeouts", async () => {
    await job();
    for (const member of [alice, bob]) member.timeOutByModerator(60 * MINUTE);
    await playAll(false, false, false);
    expect(lastPosted().content).toContain("MAULED");
    expect(lastPosted().content).not.toMatch(/ransom|a minute of/);
  });

  it("is offered one for the game's", async () => {
    await job();
    await playAll(false, false, false);
    expect(lastPosted().content).toMatch(
      /a minute of their dignity.*\n.*ransom/,
    );
  });

  it("is offered one only for those the game timed out", async () => {
    await job();
    alice.timeOutByModerator(60 * MINUTE);
    await playAll(false, false, false);
    expect(lastPosted().content).toContain("/gold ransom <@12> out.");
    expect(lastPosted().content).not.toContain("a minute of");
  });
});

describe("after a restart", () => {
  it("returns the stakes of an unfinished heist", async () => {
    await playBeforeRestart(job);
    await restart();
    expect(crewBalances()).toEqual([100, 100, 100]);
    expect(balance(BOT_ID)).toBe(HOARD);
    expect(snapshots()).toEqual([]);
    expect(lastPosted().content).toContain("interrupted by a bot restart");
  });

  it("finishes paying a heist that was over", async () => {
    await playBeforeRestart(async () => {
      await job();
      await playAll(true, true);
      collection("GoldWallets").fail("findOneAndUpdate", 1, "after");
      await playStage(true);
    });
    await restart();
    expect(balance(BOT_ID)).toBe(150);
    expect(goldSupply()).toBe(ALL_GOLD);
    expect(openHolds()).toEqual([]);
    expect(snapshots()).toEqual([]);
  });

  it("keeps the snapshot until the refund went through", async () => {
    await playBeforeRestart(job);
    collection("GoldWallets").fail("findOneAndUpdate", 1, "before", 1);
    await restart();
    expect(snapshots()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(snapshots()).toEqual([]);
    expect(crewBalances()).toEqual([100, 100, 100]);
  });

  it("does not refund a heist that was paid before there were receipts", async () => {
    snapshots().push({
      heistId: "legacy",
      guildId: guild.id,
      channelId: "x",
      currentMessageId: null,
      hostId: "11",
      buyin: 5,
      phase: "active",
      crew: [{ userId: "11" }, { userId: "12" }],
      updatedAt: 1,
    });
    history().push({ heistId: "legacy" });
    await restart();
    expect(crewBalances()).toEqual([100, 100, 100]);
    expect(snapshots()).toEqual([]);
  });

  it("refunds a snapshot from before stakes were held, once", async () => {
    snapshots().push({
      heistId: "legacy",
      guildId: guild.id,
      channelId: "x",
      currentMessageId: null,
      hostId: "11",
      buyin: 5,
      phase: "active",
      crew: [{ userId: "11" }, { userId: "12" }],
      updatedAt: 1,
    });
    collection("LuposActiveHeists").fail("deleteOne");
    await restart();
    await restart();
    expect(crewBalances()).toEqual([105, 105, 100]);
    expect(snapshots()).toEqual([]);
  });
});
