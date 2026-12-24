import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  balance,
  collection,
  failCommit,
  goldSupply,
  ledger,
  openHolds,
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

const { moveGold, payPot, returnHold, spendStake, takeStake } =
  await import("../goldEscrow.ts");
const { inTransaction, settleOnce } = await import("../goldTransaction.ts");

const wallets = () => collection("GoldWallets");
const receipts = () => collection("GoldReceipts");

let guild: FakeGuild;

beforeEach(() => {
  ({ guild } = startOver());
});

afterEach(() => {
  vi.useRealTimers();
});

/** 30g from Alice, or from `from`, to Bob or to whoever is named. */
const gift = (key = "gift", to = "12", from = "11") =>
  moveGold(guild.id, { userId: from }, "gift_sent", key, [
    { userId: to, amount: 30, reason: "gift_received" },
  ]);

describe("a transfer", () => {
  it("creates the recipient's wallet once when two first gifts race", async () => {
    // The first gift finds no wallet, and sees the second one's afterwards.
    wallets().delay("findOne", 10);
    const gifts = [gift("a", "77", "11"), gift("b", "77", "12")];
    await vi.advanceTimersByTimeAsync(10);
    expect((await Promise.all(gifts)).map(({ ok }) => ok)).toEqual([
      true,
      true,
    ]);
    expect(balance("77")).toBe(60);
    expect(goldSupply()).toBe(300);
  });

  it("is made once when it is asked for twice at once", async () => {
    // Every call takes as long as the other's, so the two run abreast.
    wallets().delay("findOneAndUpdate", 5, 8);
    const gifts = Promise.all([gift("same", "77"), gift("same", "77")]);
    await vi.advanceTimersByTimeAsync(40);
    await gifts;
    expect([balance("11"), balance("77")]).toEqual([70, 30]);
    expect(ledger("gift_received")).toHaveLength(1);
  });

  it("is still not made again after many others", async () => {
    await gift("first");
    for (let i = 0; i < 60; i++) {
      await gift(`there ${i}`, "13", "12");
      await gift(`back ${i}`, "12", "13");
    }
    expect(await gift("first")).toMatchObject({ ok: true, balance: 70 });
    expect([balance("11"), balance("12")]).toEqual([70, 130]);
  });

  it("moves nothing when only the recipient's part fails", async () => {
    wallets().fail("findOneAndUpdate", 1, "before", 1);
    expect(await gift()).toEqual({ ok: false, error: "failed" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect([balance("11"), balance("12")]).toEqual([100, 100]);
    expect(collection("GoldTransactions").documents).toEqual([]);
  });

  it("goes by its receipt when Mongo's answer was lost", async () => {
    failCommit("after");
    expect(await gift()).toEqual({ ok: true, balance: 70, received: [130] });
  });

  it("stays undone once it was said to have failed", async () => {
    failCommit("before");
    expect(await gift()).toEqual({ ok: false, error: "failed" });
    expect(await gift()).toEqual({ ok: false, error: "failed" });
    expect([balance("11"), balance("12")]).toEqual([100, 100]);
  });

  it("does not call it failed when nobody can tell", async () => {
    failCommit("after");
    receipts().fail("insertOne", 1, "before", 1);
    expect(await gift()).toEqual({ ok: false, error: "unknown" });
  });

  it("is refused when there is too little gold", async () => {
    wallet("11")!.balance = 29;
    expect(await gift()).toEqual({ ok: false, error: "insufficient" });
    expect([balance("11"), balance("12")]).toEqual([29, 100]);
  });
});

describe("a stake", () => {
  const stake = { userId: "11", stakeKey: "s", amount: 40 };
  const take = () =>
    takeStake(guild.id, stake, "royale_wager", "royale_refund", {});
  const giveBack = () => returnHold(guild.id, stake, "royale_refund");

  it("is gold the member still owns until the game is settled", async () => {
    await take();
    expect(balance("11")).toBe(60);
    expect(goldSupply()).toBe(300);
  });

  it("goes back once, and is no earning", async () => {
    await take();
    await giveBack();
    await giveBack();
    expect(balance("11")).toBe(100);
    expect(wallet("11")?.lifetimeEarned).toBe(0);
  });

  it("is refused when the member has too little", async () => {
    wallet("11")!.balance = 39;
    expect(await take()).toEqual({ ok: false, error: "insufficient" });
    expect(openHolds()).toEqual([]);
  });

  it("goes back when it was taken but nobody could tell", async () => {
    failCommit("after");
    receipts().fail("insertOne", 2, "before", 1);
    expect(await take()).toEqual({ ok: false, error: "unknown" });
    await settle();
    expect(balance("11")).toBe(60);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(balance("11")).toBe(100);
    expect(openHolds()).toEqual([]);
  });

  it("pays no pot unless every stake in it is there", async () => {
    await take();
    const stakes = [stake, { userId: "12", stakeKey: "gone" }];
    await expect(
      settleOnce("pot", (session) =>
        payPot(session, guild.id, stakes, { userId: "11" }, 72, "royale_pot", {
          gameId: "g",
          wager: 40,
        }),
      ),
    ).rejects.toThrow("not held");
    expect(balance("11")).toBe(60);
    expect(openHolds()).toHaveLength(1);
  });

  it("is spent and returned by one of two that try", async () => {
    await take();
    await inTransaction((session) => spendStake(session, guild.id, stake));
    await giveBack();
    expect(balance("11")).toBe(60);
  });
});
