import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  balance,
  click,
  collection,
  discordFailures,
  goldSupply,
  lastPosted,
  ledger,
  openHolds,
  playBeforeRestart,
  rigRandom,
  runCommand,
  settle,
  startOver,
  wallet,
} from "../../__tests__/support/gameHarness.ts";
import type {
  FakeGuild,
  FakeMember,
} from "../../__tests__/support/gameHarness.ts";

vi.mock(
  "#root/services/MongoService.ts",
  async () =>
    (await import("../../__tests__/support/gameHarness.ts")).mongoServiceMock,
);

const { executeDeathrollRoyale } = await import("../royale.ts");
const { recoverRoyales } = await import("../royalePersistence.ts");
const { settleGold } = await import("../../gold/settlement.ts");

const MINUTE = 60_000;
const WAGER = 50;
/** Two stakes minus the house's tenth. */
const POT = 90;

const snapshots = () => collection("DeathrollRoyaleActiveGames").documents;
const history = () => collection("DeathRollRoyaleHistory").documents;
const balances = () => [balance("11"), balance("12"), balance("13")];

let guild: FakeGuild;
let alice: FakeMember;
let bob: FakeMember;
let carol: FakeMember;

/** Alice's lobby, on the table. */
function lobby(integers: Record<string, number> = {}) {
  return runCommand(executeDeathrollRoyale, alice, {
    integers: { wager: WAGER, ...integers },
  });
}

/** Alice against Bob, with the first turn on the table. */
async function duel() {
  const message = await lobby();
  click(bob, message, "join");
  await settle();
  click(alice, message, "start");
  await settle();
  return lastPosted();
}

/** All three, with the first turn on the table. */
async function trio(wager = WAGER) {
  const message = await lobby({ wager });
  click(bob, message, "join");
  click(carol, message, "join");
  await settle();
  click(alice, message, "start");
  await settle();
}

/** The member whose turn the newest message shows. */
function onTurn() {
  const [, id] = lastPosted().content.match(/<@(\d+)>, it's your turn/)!;
  return [alice, bob, carol].find((member) => member.id === id)!;
}

/** The player on turn rolls a 0 and is out. */
async function rollZero() {
  const loser = onTurn();
  rigRandom(0);
  click(loser, lastPosted(), "roll");
  await settle();
  return loser;
}

beforeEach(() => {
  ({ guild, alice, bob, carol } = startOver());
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the lobby", () => {
  it("returns the host's entry when it cannot be posted", async () => {
    discordFailures.editReply = 1;
    await expect(lobby()).rejects.toThrow();
    expect(balance("11")).toBe(100);
    expect(snapshots()).toEqual([]);
  });

  it("takes one entry from a player who clicks Join twice", async () => {
    const message = await lobby();
    click(bob, message, "join");
    const again = click(bob, message, "join")!;
    await settle();
    expect(again[0]).toMatch(/already being let in/);
    expect(balance("12")).toBe(50);
    expect(message.content).toContain("Players (2/8)");
  });

  it("gives the last seat to one of two players", async () => {
    const message = await lobby({ max_players: 2 });
    click(bob, message, "join");
    const late = click(carol, message, "join")!;
    await settle();
    expect(late[0]).toMatch(/full/);
    expect(balances()).toEqual([50, 50, 100]);
    expect(lastPosted().content).toContain("The royale begins!");
  });

  it("returns the entry of a player who joins as it is cancelled", async () => {
    const message = await lobby();
    const joining = click(bob, message, "join")!;
    click(alice, message, "cancel");
    await settle();
    expect(joining[0]).toMatch(/closed before you got in.*refunded/);
    expect(balances()).toEqual([100, 100, 100]);
    expect(openHolds()).toEqual([]);
    expect(snapshots()).toEqual([]);
    expect(message.content).toContain("was cancelled");
  });

  it("returns the entry of a player who joins as it starts", async () => {
    const message = await lobby();
    click(bob, message, "join");
    await settle();
    click(carol, message, "join");
    click(alice, message, "start");
    await settle();
    expect(balances()).toEqual([50, 50, 100]);
    expect(lastPosted().content).toContain("2 fighters enter");
  });

  it("lets a player leave and come back for one entry", async () => {
    const message = await lobby();
    for (const button of ["join", "leave", "join"]) {
      click(bob, message, button);
      await settle();
    }
    expect(balance("12")).toBe(50);
    expect(openHolds()).toHaveLength(2);
  });

  it("refunds everyone when nobody starts it", async () => {
    const message = await lobby();
    click(bob, message, "join");
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(message.content).toContain("All wagers refunded");
    expect(balances()).toEqual([100, 100, 100]);
  });

  it("refunds everyone when its message is deleted", async () => {
    const message = await lobby();
    click(bob, message, "join");
    await settle();
    await message.delete();
    await settle();
    expect(balances()).toEqual([100, 100, 100]);
    expect(lastPosted().content).toContain("called off. All wagers refunded.");
  });
});

describe("a royale", () => {
  it("pays the pot once, and counts it without the winner's own entry", async () => {
    await duel();
    const loser = await rollZero();
    const winner = loser === alice ? bob : alice;
    expect(balance(winner.id)).toBe(50 + POT);
    expect(balance(loser.id)).toBe(50);
    expect(wallet(winner.id)?.lifetimeEarned).toBe(POT - WAGER);
    expect(openHolds()).toEqual([]);
    expect(snapshots()).toEqual([]);
    expect(history()).toHaveLength(1);
    expect(loser.timeouts).toEqual([5 * MINUTE]);
  });

  it("pings the player on turn, never one who is out, and the winner", async () => {
    await trio();
    expect(lastPosted().allowedMentions).toEqual({ users: [onTurn().id] });

    const out = await rollZero();
    expect(lastPosted().content).toContain(`💀 **Out:** <@${out.id}>`);
    expect(lastPosted().allowedMentions).toEqual({ users: [onTurn().id] });

    await rollZero();
    const [, winnerId] = lastPosted().content.match(/<@(\d+)> WINS/)!;
    expect(lastPosted().allowedMentions).toEqual({ users: [winnerId] });
  });

  it("goes on when the click can no longer be answered", async () => {
    await duel();
    discordFailures.followUp = 1;
    rigRandom(0.5);
    click(onTurn(), lastPosted(), "roll");
    await settle();
    expect(click(onTurn(), lastPosted(), "roll")).not.toBeNull();
  });

  it("refunds everyone when the next turn cannot be posted", async () => {
    await duel();
    discordFailures.followUp = 1;
    discordFailures.send = 1;
    rigRandom(0.5);
    click(onTurn(), lastPosted(), "roll");
    await settle();
    expect(balances()).toEqual([100, 100, 100]);
    expect(lastPosted().content).toContain("called off. All wagers refunded.");
    expect(snapshots()).toEqual([]);
  });

  it("is nobody's loss when a moderator deletes the message", async () => {
    const message = await duel();
    await message.delete();
    await settle();
    expect(balances()).toEqual([100, 100, 100]);
    expect(history()).toEqual([]);
    expect([...alice.timeouts, ...bob.timeouts]).toEqual([]);
  });

  it("is lost by the player who lets the time run out", async () => {
    await duel();
    const idle = onTurn();
    const winner = idle === alice ? bob : alice;
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(balance(winner.id)).toBe(50 + POT);
    expect(lastPosted().content).toContain("forfeited");
  });

  it("says that the pot is not paid when Mongo fails, then pays it", async () => {
    await duel();
    collection("GoldWallets").fail("findOneAndUpdate");
    await rollZero();
    expect(lastPosted().content).toContain("could not be paid yet");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(balance("11") + balance("12")).toBe(100 + POT);
    expect(openHolds()).toEqual([]);
    expect(history()).toHaveLength(1);
  });
});

describe("a free royale", () => {
  /** Who won it, once two of the three are out. */
  async function wonBy() {
    await trio(0);
    await rollZero();
    await rollZero();
    const [, id] = lastPosted().content.match(/<@(\d+)> WINS/)!;
    return id;
  }

  it("pays its winner the prize it announces", async () => {
    const winnerId = await wonBy();
    expect(lastPosted().content).toContain("takes the pot: **🪙 6g**");
    expect(lastPosted().content).toContain("New balance: 🪙 106g");
    expect(balance(winnerId)).toBe(106);
    expect(wallet(winnerId)?.lifetimeEarned).toBe(6);
    expect(goldSupply()).toBe(306);
    expect(history()[0]).toMatchObject({ winnerId, pot: 6, wager: 0 });
  });

  it("pays its prize once when the bot restarts before it did", async () => {
    let winnerId = "";
    await playBeforeRestart(async () => {
      collection("GoldWallets").fail("findOneAndUpdate");
      winnerId = await wonBy();
    });
    expect(balances()).toEqual([100, 100, 100]);
    await restart();
    await restart();
    expect(balance(winnerId)).toBe(106);
    expect(ledger("royale_pot")).toHaveLength(1);
    expect(snapshots()).toEqual([]);
  });

  it("takes and returns nothing when it is called off", async () => {
    await trio(0);
    await lastPosted().delete();
    await settle();
    expect(lastPosted().content).toMatch(/was called off\.$/);
    expect(balances()).toEqual([100, 100, 100]);
    expect(collection("GoldTransactions").documents).toEqual([]);
  });
});

describe("a loser a moderator has timed out", () => {
  const byModerator = () => onTurn().timeOutByModerator(60 * MINUTE);

  it("is not said to serve the game's timeout, nor offered for ransom", async () => {
    await trio();
    byModerator();
    await rollZero();
    expect(lastPosted().content).toContain("is ELIMINATED! Number resets");

    byModerator();
    const loser = await rollZero();
    expect(lastPosted().content).toContain(`<@${loser.id}> rolled **0**!`);
    expect(lastPosted().content).not.toMatch(/timed out|ransom/);
  });

  it("hears of both when the timeout is the game's", async () => {
    await trio();
    await rollZero();
    expect(lastPosted().content).toContain("ELIMINATED! (1min timeout)");
    await rollZero();
    expect(lastPosted().content).toContain("timed out for 5 minutes!");
    expect(lastPosted().content).toContain("/gold ransom");
  });
});

const restart = () =>
  settleGold("interrupted royales", () => recoverRoyales(guild.asClient()));

describe("after a restart", () => {
  it("returns every entry of an unfinished royale", async () => {
    await playBeforeRestart(duel);
    await restart();
    expect(balances()).toEqual([100, 100, 100]);
    expect(lastPosted().content).toContain("All wagers have been refunded.");
    expect(snapshots()).toEqual([]);
  });

  it("pays a royale that was won but not paid", async () => {
    await playBeforeRestart(async () => {
      await duel();
      collection("GoldWallets").fail("findOneAndUpdate");
      await rollZero();
    });
    expect(goldSupply()).toBe(300);
    await restart();
    expect(balance("11") + balance("12")).toBe(100 + POT);
    expect(history()).toHaveLength(1);
    expect(snapshots()).toEqual([]);
  });

  it("keeps the snapshot until the refund went through", async () => {
    await playBeforeRestart(duel);
    collection("GoldWallets").fail("findOneAndUpdate", 1, "before", 1);
    await restart();
    expect(snapshots()).toHaveLength(1);
    expect(balances()).toEqual([50, 50, 100]);
    expect(lastPosted().content).not.toContain("refunded");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(snapshots()).toEqual([]);
    expect(balances()).toEqual([100, 100, 100]);
  });

  it("returns an entry no snapshot knows of", async () => {
    await playBeforeRestart(async () => {
      await lobby();
      snapshots().length = 0;
    });
    await restart();
    expect(balance("11")).toBe(100);
  });

  it("does not refund a royale that was paid before there were receipts", async () => {
    snapshots().push({
      gameId: "legacy",
      guildId: guild.id,
      channelId: "x",
      currentMessageId: null,
      hostId: "11",
      wager: 30,
      phase: "active",
      players: [{ userId: "11" }, { userId: "12" }],
      updatedAt: 1,
    });
    history().push({ gameId: "legacy" });
    await restart();
    expect(balances()).toEqual([100, 100, 100]);
    expect(snapshots()).toEqual([]);
  });

  it("refunds a snapshot from before entries were held, once", async () => {
    snapshots().push({
      gameId: "legacy",
      guildId: guild.id,
      channelId: "x",
      currentMessageId: null,
      hostId: "11",
      wager: 30,
      phase: "active",
      players: [{ userId: "11" }, { userId: "12" }],
      updatedAt: 1,
    });
    collection("DeathrollRoyaleActiveGames").fail("deleteOne");
    await restart();
    await restart();
    expect(balances()).toEqual([130, 130, 100]);
    expect(snapshots()).toEqual([]);
  });
});
