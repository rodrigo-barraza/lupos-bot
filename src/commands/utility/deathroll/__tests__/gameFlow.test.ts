import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  balance,
  click,
  collection,
  discordFailures,
  failCommit,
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

vi.mock(
  "#root/services/MongoService.ts",
  async () =>
    (await import("../../__tests__/support/gameHarness.ts")).mongoServiceMock,
);

const { executeDeathroll } = await import("../commands.ts");
const { recoverDeathrolls } = await import("../persistence.ts");
const { settleGold } = await import("../../gold/settlement.ts");

const MINUTE = 60_000;
const WAGER = 50;
/** Both stakes minus the house's tenth. */
const POT = 90;

const history = () => collection("DeathRollGameHistory").documents;
const snapshots = () => collection("DeathrollActiveGames").documents;
const winGold = () =>
  ledger("deathroll_win").reduce((sum, row) => sum + row.amount, 0);

let guild: FakeGuild;
let alice: FakeMember;
let bob: FakeMember;
let carol: FakeMember;

/** Alice's challenge, on the table. */
async function challenge(wager = WAGER, opponent?: FakeMember) {
  return runCommand(executeDeathroll, alice, {
    integers: { wager },
    users: opponent ? { opponent } : {},
  });
}

/** What the coin comes to when it picks Bob, who accepted, or Alice. */
const FOR_BOB = 0;
const FOR_ALICE = 0.9;

/** Bob accepts, and the one the coin picks rolls `roll` (of 0..100). */
async function accept(message: FakeMessage, roll: number, coin = FOR_BOB) {
  rigRandom(coin, (roll + 0.5) / 101);
  const clicked = click(bob, message, "engage");
  await settle();
  return clicked;
}

/** A game Bob has lost: his very first roll was a 0. */
async function lostByBob(wager = WAGER) {
  await accept(await challenge(wager), 0);
  return lastPosted();
}

beforeEach(() => {
  ({ guild, alice, bob, carol } = startOver());
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a wagered deathroll", () => {
  it("holds both stakes, then pays the pot once and nothing else", async () => {
    await lostByBob();
    expect(balance("11")).toBe(50);
    expect(goldSupply()).toBe(300);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(balance("11")).toBe(50 + POT + winGold());
    expect(balance("12")).toBe(50);
    expect(openHolds()).toEqual([]);
    expect(snapshots()).toEqual([]);
    expect(history()).toHaveLength(1);
    expect(bob.timeouts).toEqual([5 * MINUTE]);
  });

  it("counts only the opponent's half of the pot as earned", async () => {
    await lostByBob();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(wallet("11")?.lifetimeEarned).toBe(POT - WAGER + winGold());
    expect(wallet("12")?.lifetimeEarned).toBe(0);
  });

  it("pings only the player whose turn it is, and the winner at the end", async () => {
    await accept(await challenge(), 40);
    expect(lastPosted().allowedMentions).toEqual({ users: ["11"] });
    rigRandom(0);
    click(alice, lastPosted(), "roll");
    await settle();
    expect(lastPosted().allowedMentions).toEqual({ users: ["12"] });
  });
});

describe("the first roll", () => {
  const firstRoller = () =>
    /<@(\d+)> roll first/.exec(lastPosted().content)?.[1];

  it("falls to either player, by a coin", async () => {
    await accept(await challenge(), 40);
    expect(firstRoller()).toBe("12");
    expect(lastPosted().content).toContain("<@11>, it's your turn");

    await accept(await challenge(0), 60, FOR_ALICE);
    expect(firstRoller()).toBe("11");
    expect(lastPosted().content).toContain("<@12>, it's your turn");
  });

  it("can lose the game for the one who made the challenge", async () => {
    await accept(await challenge(), 0, FOR_ALICE);
    expect(lastPosted().content).toContain("🏆 <@12> wins");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(alice.timeouts).toEqual([5 * MINUTE]);
    expect(balance("12")).toBe(50 + POT + winGold());
  });
});

describe("what a game says", () => {
  it("shows the number, the turn, and who rolled what", async () => {
    await accept(await challenge(), 40);
    rigRandom(0.5);
    click(alice, lastPosted(), "roll");
    await settle();
    const { content } = lastPosted();
    expect(content).toContain("🪙 50g each, winner takes 🪙 90g");
    expect(content).toMatch(/^# 20$/m);
    expect(content).toContain("-# From 100. 🪙 The coin had <@12> roll first.");
    expect(content).toContain("-# <@12> 40\n-# <@11> 20");
  });

  it("leads its end with the winner, and announces no timeout yet", async () => {
    const { content } = await lostByBob();
    expect(content).toMatch(
      /^## 🏆 <@11> wins 🪙 \d+g\n<@12> rolled \*\*0\*\*/,
    );
    expect(content).not.toMatch(/timed out/);
  });

  it.each([
    [WAGER, "Double or nothing: 10 min timeout, same 🪙 90g pot"],
    [0, "Double or nothing: 10 min timeout"],
  ])("says on the button what is at stake (%sg)", async (wager, label) => {
    const [row] = (await lostByBob(wager)).components;
    expect(row.components[0].data).toMatchObject({ label });
  });
});

describe("the challenge", () => {
  it("returns the stake when it cannot be posted", async () => {
    discordFailures.editReply = 1;
    await expect(challenge()).rejects.toThrow();
    expect(balance("11")).toBe(100);
    expect(openHolds()).toEqual([]);
  });

  it("lets one of two people in when both accept at once", async () => {
    const message = await challenge();
    rigRandom(0.5);
    const first = click(bob, message, "engage")!;
    const second = click(carol, message, "engage")!;
    await settle();
    expect(first).toEqual([]);
    expect(second[0]).toMatch(/already accepting/);
    expect(balance("13")).toBe(100);
    expect(balance("12")).toBe(50);
  });

  it("cannot be declined while someone is accepting it", async () => {
    const message = await challenge();
    rigRandom(0.5);
    click(bob, message, "engage");
    const decline = click(carol, message, "decline")!;
    await settle();
    expect(decline[0]).toMatch(/already accepting/);
    expect(openHolds()).toHaveLength(2);
  });

  it("refunds a decline once, even when its message cannot be updated", async () => {
    const message = await challenge();
    discordFailures.update = 1;
    click(bob, message, "decline");
    await settle();
    expect(balance("11")).toBe(100);
    expect(message.content).toContain("denied");
    expect(message.components).toEqual([]);
    expect(click(carol, message, "x")).toBeNull();
    expect(posted).toHaveLength(1);
  });

  it("stays open when the acceptor cannot pay, and expires with a refund", async () => {
    const message = await challenge();
    wallet("12")!.balance = 10;
    const clicked = click(bob, message, "engage")!;
    await settle();
    expect(clicked[0]).toMatch(/need/);

    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(message.content).toContain("50g wager refunded");
    expect(balance("11")).toBe(100);
    expect(snapshots()).toEqual([]);
  });

  it("says so when the refund has not gone through yet, then makes it", async () => {
    const message = await challenge();
    collection("GoldWallets").fail("findOneAndUpdate");
    click(bob, message, "decline");
    await settle();
    expect(message.content).toContain("on its way back");
    expect(snapshots()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(balance("11")).toBe(100);
    expect(snapshots()).toEqual([]);
  });

  it("stands when Mongo took the stake and only its answer was lost", async () => {
    failCommit("after");
    const message = await challenge();
    expect(message.content).not.toMatch(/Couldn't take your wager/);
    expect(balance("11")).toBe(50);
    expect(openHolds()).toHaveLength(1);
  });

  it("gives a stake back when nobody could tell whether it was taken", async () => {
    failCommit("after");
    collection("GoldReceipts").fail("insertOne", 1, "before", 1);
    const message = await challenge();
    expect(message.content).toMatch(/Couldn't take your wager/);
    await settle();
    expect(balance("11")).toBe(100);
    expect(openHolds()).toEqual([]);
  });

  it("starts no game when it is deleted while someone accepts", async () => {
    const message = await challenge();
    collection("GoldWallets").delay("findOneAndUpdate", 1_000);
    rigRandom(0);
    click(bob, message, "engage");
    await settle();
    await message.delete();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(lastPosted().content).toMatch(/called off.*50g wager refunded/);
    expect([balance("11"), balance("12")]).toEqual([100, 100]);

    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(bob.timeouts).toEqual([]);
    expect(history()).toEqual([]);
    expect(openHolds()).toEqual([]);
  });
});

describe("a roll that cannot be shown", () => {
  it("goes to the channel when the click can no longer be answered", async () => {
    const message = await challenge();
    discordFailures.followUp = 1;
    await accept(message, 40);
    expect(lastPosted().content).toContain("it's your turn");
    expect(click(alice, lastPosted(), "roll")).not.toBeNull();
  });

  it("calls the game off and refunds both when nothing can be posted", async () => {
    const message = await challenge();
    discordFailures.followUp = 1;
    discordFailures.send = 1;
    await accept(message, 40);
    expect(balance("11")).toBe(100);
    expect(balance("12")).toBe(100);
    expect(lastPosted().content).toMatch(/called off.*50g wager refunded/);
    expect(snapshots()).toEqual([]);
  });

  it("keeps the turn when only the old message fails to update", async () => {
    await accept(await challenge(), 40);
    const before = lastPosted();
    discordFailures.update = 1;
    rigRandom(0.5);
    click(alice, before, "roll");
    await settle();
    const open = posted.filter((message) =>
      message.collectors.some((collector) => !collector.ended),
    );
    expect(open).toEqual([lastPosted()]);
    expect(lastPosted().content).toContain("<@12>, it's your turn");
  });
});

describe("a turn that is not taken", () => {
  it("is lost when the time runs out", async () => {
    await accept(await challenge(), 40);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(balance("12")).toBe(50 + POT + winGold());
    const { content, components } = lastPosted();
    expect(content).toMatch(
      /^## 🏆 <@12> wins 🪙 \d+g\n<@11> took too long to roll and loses\./,
    );
    expect(content).not.toContain("your turn");
    expect(content).toContain("<@11> has been timed out for 5 minutes.");
    expect(components).toEqual([]);
    expect(history()[0].endReason).toBe("timeout");
    expect(alice.timeouts).toEqual([5 * MINUTE]);
  });

  it("is nobody's loss when a moderator deletes the message", async () => {
    await accept(await challenge(), 40);
    const game = lastPosted();
    await game.delete();
    await settle();
    expect(balance("11")).toBe(100);
    expect(balance("12")).toBe(100);
    expect(alice.timeouts).toEqual([]);
    expect(history()).toEqual([]);
    expect(posted.filter((m) => m.content.includes("called off"))).toHaveLength(
      1,
    );
    expect(lastPosted().components).toEqual([]);
  });

  it("is still paid when Mongo fails the first time", async () => {
    await accept(await challenge(), 40);
    collection("DeathRollGameHistory").fail("insertOne");
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(lastPosted().content).toContain("could not be paid yet");
    expect(balance("12")).toBe(50);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(balance("12")).toBe(50 + POT + winGold());
    expect(openHolds()).toEqual([]);
  });
});

describe("a free deathroll", () => {
  it("saves its result and the house's gold together", async () => {
    await lostByBob(0);
    collection("GoldTransactions").fail("insertOne");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(posted.at(-1)!.content).toContain("could not be paid yet");
    expect(history()).toEqual([]);
    expect(balance("11")).toBe(100);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(history()).toHaveLength(1);
    expect(winGold()).toBeGreaterThan(0);
    expect(balance("11")).toBe(100 + winGold());
  });

  it("keeps the streak and the last game of a newer one saved before it", async () => {
    const stats = collection("DeathRollUserStats");
    const ofBob = () => stats.documents.find(({ userId }) => userId === "12")!;
    await lostByBob(0);
    const lostAt = Date.now();
    stats.fail("updateOne");
    await vi.advanceTimersByTimeAsync(10_000);

    await accept(
      await runCommand(executeDeathroll, carol, { integers: { wager: 0 } }),
      40,
    );
    rigRandom(0);
    carol.moderatable = false;
    click(carol, lastPosted(), "roll");
    await settle();
    const wonAt = Date.now();
    await vi.advanceTimersByTimeAsync(4_000);
    const offer = lastPosted();
    click(bob, offer, "don_agree");
    click(carol, offer, "don_agree");
    await settle();
    const newer = structuredClone(ofBob());
    expect(newer).toMatchObject({ lastPlayedAt: wonAt, currentStreak: 1 });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(history().map(({ endedAt }) => endedAt)).toEqual([wonAt, lostAt]);
    const { mmr, rd, ...rest } = ofBob();
    expect(mmr).toBeLessThan(newer.mmr);
    expect(rd).toBeLessThan(newer.rd);
    expect(newer).toMatchObject(rest);
    expect(winGold()).toBe(balance("11") - 100 + balance("12") - 100);
  });

  it("counts once when its loser finished another before the retry", async () => {
    const stats = collection("DeathRollUserStats");
    await lostByBob(0);
    // The loser's statistics are written, the winner's are not.
    stats.fail("updateOne", 1, "before", 1);
    await vi.advanceTimersByTimeAsync(10_000);

    const second = await runCommand(executeDeathroll, carol, {
      integers: { wager: 0 },
    });
    await accept(second, 0);
    const offer = lastPosted();
    carol.moderatable = false;
    click(bob, offer, "don_agree");
    click(carol, offer, "don_agree");
    await settle();
    expect(history()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(history()).toHaveLength(2);
    const winners = history().map(({ winnerId }) => winnerId);
    expect(winners).toEqual(["13", "11"]);
    const loser = stats.documents.find(({ userId }) => userId === "12")!;
    expect(loser.currentStreak).toBe(-2);
    expect(ledger("deathroll_win")).toHaveLength(2);
  });
});

describe("Double or Nothing", () => {
  it("plays on with the same stakes and one snapshot", async () => {
    const offer = await lostByBob();
    rigRandom(0.49);
    click(bob, offer, "don_agree");
    await settle();
    click(alice, offer, "don_agree");
    await settle();
    expect(lastPosted().content).toContain("it's your turn");
    expect(goldSupply()).toBe(300);
    expect(snapshots()).toHaveLength(1);
    expect(snapshots()[0]).toMatchObject({ phase: "active", wager: WAGER });
    expect(snapshots()[0].pendingResult).toBeUndefined();

    rigRandom(0);
    click(bob, lastPosted(), "roll");
    await settle();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(history()).toHaveLength(1);
    expect(balance("11")).toBe(50 + POT + winGold());
    expect(bob.timeouts).toEqual([10 * MINUTE]);
  });

  it("has one deadline that no click moves", async () => {
    const offer = await lostByBob();
    await vi.advanceTimersByTimeAsync(9_000);
    click(carol, offer, "don_agree");
    click(bob, offer, "don_agree");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(offer.content).toContain("Time's up!");
    expect(history()).toHaveLength(1);
  });

  it("offers the game once when the first click fails to update", async () => {
    const offer = await lostByBob();
    discordFailures.update = 1;
    click(bob, offer, "don_agree");
    await settle();
    expect(lastPosted()).toBe(offer);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(balance("11")).toBe(50 + POT + winGold());
  });

  it("lets the first result stand when a player can't be timed out", async () => {
    const offer = await lostByBob();
    alice.moderatable = false;
    click(bob, offer, "don_agree");
    click(alice, offer, "don_agree");
    await settle();
    expect(balance("11")).toBe(50 + POT + winGold());
    expect(openHolds()).toEqual([]);
    expect(bob.timeouts).toEqual([5 * MINUTE]);
    expect(offer.content).toContain("can't be played");
  });

  it("lets the first result stand when the rematch cannot be posted", async () => {
    const offer = await lostByBob();
    rigRandom(0.5);
    discordFailures.followUp = 1;
    discordFailures.send = 1;
    click(bob, offer, "don_agree");
    click(alice, offer, "don_agree");
    await settle();
    expect(balance("11")).toBe(50 + POT + winGold());
    expect(history()).toHaveLength(1);
    expect(snapshots()).toEqual([]);
  });

  it("leaves a moderator's timeout alone", async () => {
    const offer = await lostByBob();
    click(bob, offer, "don_agree");
    await settle();
    const until = bob.timeOutByModerator(60 * MINUTE);
    click(alice, offer, "don_agree");
    await settle();
    expect(bob.timeouts).toEqual([]);
    expect(bob.communicationDisabledUntilTimestamp).toBe(until);
    expect(balance("11")).toBe(50 + POT + winGold());
  });
});

describe("the way out of a timeout", () => {
  it("is offered once the game's own timeout stands", async () => {
    const offer = await lostByBob();
    expect(offer.content).not.toContain("ransom");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(offer.content).toContain("has been timed out for 5 minutes");
    expect(offer.content).toContain("/gold ransom");
  });

  it("is not offered for a moderator's timeout", async () => {
    const offer = await lostByBob();
    bob.timeOutByModerator(60 * MINUTE);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(offer.content).toContain("The result stands.");
    expect(offer.content).not.toContain("ransom");
  });
});

describe("after a restart", () => {
  const restart = () =>
    settleGold("interrupted games", () => recoverDeathrolls(guild.asClient()));

  it("returns both wagers of an unfinished game", async () => {
    await playBeforeRestart(async () => accept(await challenge(), 40));
    await restart();
    expect(balance("11")).toBe(100);
    expect(balance("12")).toBe(100);
    expect(snapshots()).toEqual([]);
    expect(lastPosted().content).toContain("interrupted by a bot restart");
  });

  it("pays a game that was already decided", async () => {
    await playBeforeRestart(() => lostByBob());
    await restart();
    expect(balance("11")).toBe(50 + POT + winGold());
    expect(history()[0].endReason).toBe("interrupted");
    expect(bob.timeouts).toEqual([5 * MINUTE]);
  });

  it("keeps the snapshot until the refund went through", async () => {
    await playBeforeRestart(async () => accept(await challenge(), 40));
    collection("GoldWallets").fail("findOneAndUpdate", 1, "before", 1);
    await restart();
    expect(snapshots()).toHaveLength(1);
    expect(lastPosted().content).not.toContain("interrupted");
    expect([balance("11"), balance("12")]).toEqual([50, 50]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(snapshots()).toEqual([]);
    expect(balance("11")).toBe(100);
    expect(balance("12")).toBe(100);
  });

  it("pays all of a payout that stopped half way, once", async () => {
    const stats = collection("DeathRollUserStats");
    await playBeforeRestart(async () => {
      await lostByBob();
      stats.fail("updateOne", 1, "before", 1);
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(balance("11")).toBe(50);
    expect([...history(), ...stats.documents]).toEqual([]);
    await restart();
    await restart();
    expect(balance("11")).toBe(50 + POT + winGold());
    expect(history()).toHaveLength(1);
    expect(stats.documents.map((s) => s.lastGameResult)).toEqual([
      "loss",
      "win",
    ]);
  });

  it("keeps the time at which a decided game ended", async () => {
    let endedAt = 0;
    await playBeforeRestart(async () => {
      await lostByBob();
      endedAt = Date.now();
      await vi.advanceTimersByTimeAsync(5_000);
    });
    await restart();
    expect(history()[0].endedAt).toBe(endedAt);
    const lastPlayed = collection("DeathRollUserStats").documents.map(
      ({ lastPlayedAt }) => lastPlayedAt,
    );
    expect(lastPlayed).toEqual([endedAt, endedAt]);
  });

  it("does not refund a game that was paid before there were receipts", async () => {
    snapshots().push({
      gameId: "legacy",
      guildId: guild.id,
      channelId: "x",
      messageId: "m",
      currentMessageId: null,
      initiator: "11",
      opponent: "12",
      wager: 30,
      phase: "active",
      updatedAt: 1,
    });
    history().push({ gameId: `${guild.id}_m`, winnerId: "11" });
    await restart();
    expect([balance("11"), balance("12")]).toEqual([100, 100]);
    expect(snapshots()).toEqual([]);
  });

  it("pays a free game that was already decided", async () => {
    await playBeforeRestart(() => lostByBob(0));
    await restart();
    expect(winGold()).toBeGreaterThan(0);
    expect(balance("11")).toBe(100 + winGold());
  });

  it("returns a wager taken before its game was written down", async () => {
    await playBeforeRestart(async () => {
      await challenge();
      snapshots().length = 0;
    });
    await restart();
    expect(balance("11")).toBe(100);
  });

  it("refunds a snapshot from before wagers were held, once", async () => {
    snapshots().push({
      gameId: "legacy",
      guildId: guild.id,
      channelId: "x",
      currentMessageId: null,
      initiator: "11",
      opponent: "12",
      wager: 30,
      phase: "active",
      updatedAt: 1,
    });
    collection("DeathrollActiveGames").fail("deleteOne");
    await restart();
    await restart();
    expect(balance("11")).toBe(130);
    expect(balance("12")).toBe(130);
    expect(snapshots()).toEqual([]);
  });

  it("does not touch a game of this process", async () => {
    await accept(await challenge(), 40);
    await restart();
    expect(snapshots()).toHaveLength(1);
    expect(openHolds()).toHaveLength(2);
  });
});
