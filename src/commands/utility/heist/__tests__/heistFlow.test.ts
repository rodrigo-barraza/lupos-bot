import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BOT_ID,
  balance,
  click,
  collection,
  discordFailures,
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
const { reconcileInterruptedHeists } = await import("../heistPersistence.ts");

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
    const { answers } = HEIST_RIDDLES.find(({ riddle }) =>
      stage.content.includes(riddle),
    )!;
    for (let guess = 0; guess < 5; guess++) {
      guild.channel.say(point, success ? answers[0] : "no idea");
    }
  }
  rigRandom();
  await settle();
}

async function playAll(...successes: boolean[]) {
  for (const success of successes) await playStage(success);
}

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
    collection("LuposHeistHistory").fail("updateOne", 2);
    await playStage(true);
    expect(lastPosted().content).toContain("still changing hands");
    await vi.advanceTimersByTimeAsync(40_000);
    expect(balance(BOT_ID)).toBe(150);
    expect(goldSupply()).toBe(ALL_GOLD);
    expect(ledger("heist_refund")).toHaveLength(2);
    expect(history()).toHaveLength(1);
  });
});

describe("after a restart", () => {
  const restart = () => reconcileInterruptedHeists(guild.asClient());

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
    collection("GoldWallets").fail("findOneAndUpdate", 2);
    await restart();
    expect(snapshots()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(snapshots()).toEqual([]);
    expect(crewBalances()).toEqual([100, 100, 100]);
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
