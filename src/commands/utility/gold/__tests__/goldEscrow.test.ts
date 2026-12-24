import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  balance,
  collection,
  goldSupply,
  ledger,
  openHolds,
  playBeforeRestart,
  settle,
  startOver,
  wallet,
} from "../../__tests__/support/gameHarness.ts";
import type { FakeGuild } from "../../__tests__/support/gameHarness.ts";

vi.mock(
  "#root/services/MongoService.ts",
  async () =>
    (await import("../../__tests__/support/gameHarness.ts")).mongoServiceMock,
);

const {
  moveGold,
  payFromHouse,
  resumeTransfers,
  returnAbandonedStakes,
  returnStakes,
  takeStake,
} = await import("../goldEscrow.ts");
const { adjustGold } = await import("../goldRepository.ts");

const wallets = () => collection("GoldWallets");

let guild: FakeGuild;

beforeEach(() => {
  ({ guild } = startOver());
});

afterEach(() => {
  vi.useRealTimers();
});

const gift = (key = "gift") =>
  moveGold(guild.id, { userId: "11" }, "gift_sent", key, [
    { userId: "12", amount: 30, reason: "gift_received" },
  ]);

describe("a credit with a key", () => {
  it("is made once, however often it is repeated", async () => {
    for (let i = 0; i < 3; i++) {
      const credit = await adjustGold(guild.id, "11", 5, "daily", { key: "k" });
      expect(credit).toEqual({ ok: true, balance: 105 });
    }
    expect(ledger("daily")).toHaveLength(1);
  });

  it("creates a wallet once when two first credits race", async () => {
    await Promise.all([
      adjustGold(guild.id, "77", 5, "daily", { key: "a" }),
      adjustGold(guild.id, "77", 7, "daily", { key: "b" }),
    ]);
    expect(balance("77")).toBe(12);
  });

  it("reaches the member when Mongo's answer was lost", async () => {
    wallets().fail("findOneAndUpdate", 1, "after");
    const paid = await payFromHouse(guild.id, "11", 3, "guesswho_correct", "k");
    expect(paid).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(balance("11")).toBe(103);
  });
});

describe("a stake", () => {
  const stake = { userId: "11", stakeKey: "s", amount: 40 };
  const take = () =>
    takeStake(guild.id, stake, "royale_wager", "royale_refund", {});

  it("is gold the member still owns until the game is settled", async () => {
    await take();
    expect(balance("11")).toBe(60);
    expect(goldSupply()).toBe(300);
  });

  it("goes back once, and is no earning", async () => {
    await take();
    for (let i = 0; i < 2; i++) {
      await returnStakes(guild.id, [stake], 40, "royale_refund", {
        gameId: "g",
      });
    }
    expect(balance("11")).toBe(100);
    expect(wallet("11")?.lifetimeEarned).toBe(0);
  });

  it("is refused when the member has too little", async () => {
    wallet("11")!.balance = 39;
    expect(await take()).toEqual({ ok: false, error: "insufficient" });
    expect(openHolds()).toEqual([]);
  });

  it("goes back when it was taken but the answer was lost", async () => {
    wallets().fail("findOneAndUpdate", 1, "after");
    expect(await take()).toEqual({ ok: false, error: "failed" });
    await settle();
    expect(balance("11")).toBe(100);
  });
});

describe("a transfer", () => {
  /** The hold is the first write; what fails here is the credit. */
  const failTheCredit = () =>
    wallets().fail("findOneAndUpdate", 1, "before", 1);

  it("reaches the recipient later when their credit fails", async () => {
    failTheCredit();
    expect(await gift()).toEqual({ ok: true, balance: 70, delivered: false });
    expect(balance("12")).toBe(100);
    expect(goldSupply()).toBe(300);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(balance("12")).toBe(130);
    expect(openHolds()).toEqual([]);
  });

  it("is not made when it cannot be taken from the sender", async () => {
    wallets().fail("findOneAndUpdate");
    expect(await gift()).toEqual({ ok: false, error: "failed" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(balance("11")).toBe(100);
    expect(balance("12")).toBe(100);
  });

  it("is completed after a restart, once", async () => {
    await playBeforeRestart(() => {
      failTheCredit();
      return gift();
    });
    await resumeTransfers();
    await resumeTransfers();
    expect(balance("12")).toBe(130);
    expect(goldSupply()).toBe(300);
    expect(openHolds()).toEqual([]);
  });
});

describe("after a restart", () => {
  it("returns a ransom nobody was freed for", async () => {
    await playBeforeRestart(() =>
      takeStake(
        guild.id,
        { userId: "11", stakeKey: "r", amount: 10 },
        "ransom",
        "ransom_refund",
        {},
      ),
    );
    await returnAbandonedStakes("ransom", "ransom_refund");
    expect(balance("11")).toBe(100);
  });
});
