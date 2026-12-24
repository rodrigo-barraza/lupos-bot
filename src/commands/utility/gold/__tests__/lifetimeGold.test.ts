import type { Db } from "mongodb";
import { beforeEach, describe, expect, it } from "vitest";
import { collection, resetMongo } from "../../__tests__/support/walletMongo.ts";
import { earnedGold } from "../lifetimeEarned.ts";
import { recomputeLifetimeGold } from "../lifetimeRecompute.ts";

const db = { collection } as unknown as Db;

interface Row {
  amount: number;
  reason: string;
  meta?: Record<string, unknown>;
}

/** A wallet created at 100, with the rows its ledger holds. */
function member(
  userId: string,
  wallet: { balance: number; lifetimeEarned: number },
  rows: Row[],
) {
  const key = { userId, guildId: "g" };
  collection("GoldWallets").documents.push({
    ...key,
    createdAt: 100,
    ...wallet,
  });
  for (const row of rows) {
    collection("GoldTransactions").documents.push({ ...key, at: 200, ...row });
  }
}

const lifetime = (userId: string) =>
  collection("GoldWallets").documents.find((w) => w.userId === userId)
    ?.lifetimeEarned;

beforeEach(resetMongo);

describe("what counts as earned", () => {
  it("is income, never gold that was someone's already", () => {
    expect(earnedGold("daily", 5)).toBe(5);
    for (const reason of [
      "royale_refund",
      "deathroll_refund",
      "heist_refund",
      "ransom_refund",
      "transfer_refund",
      "gift_received",
      "lupos_gift",
      "lupos_hoard_seed",
    ]) {
      expect(earnedGold(reason, 50)).toBe(0);
    }
    expect(earnedGold("shock_drop", -5)).toBe(0);
  });

  it("leaves the winner's own stake out of a pot", () => {
    expect(earnedGold("deathroll_pot", 90, { wager: 50 })).toBe(40);
    expect(earnedGold("royale_pot", 5, { wager: 0 })).toBe(5);
  });
});

describe("the recompute", () => {
  beforeEach(() => {
    // Staked 50 twice: one refund, one pot of 90.
    member("inflated", { balance: 45, lifetimeEarned: 145 }, [
      { amount: 5, reason: "daily" },
      { amount: -50, reason: "royale_wager" },
      { amount: 50, reason: "royale_refund" },
      { amount: -50, reason: "royale_wager" },
      { amount: 90, reason: "royale_pot", meta: { gameId: "r1" } },
    ]);
    collection("DeathRollRoyaleHistory").documents.push({
      gameId: "r1",
      wager: 50,
    });
    member("right", { balance: 5, lifetimeEarned: 5 }, [
      { amount: 5, reason: "daily" },
    ]);
    member("gappy", { balance: 80, lifetimeEarned: 80 }, [
      { amount: 5, reason: "daily" },
    ]);
  });

  it("only counts what it would do until it is told to apply it", async () => {
    const summary = await recomputeLifetimeGold(db, false);
    expect(summary).toMatchObject({
      wallets: 3,
      alreadyRight: 1,
      corrected: 1,
      unverifiable: 1,
      goldBefore: 230,
      goldAfter: 130,
    });
    expect(lifetime("inflated")).toBe(145);
  });

  it("corrects a wallet the ledger explains, and keeps the others", async () => {
    await recomputeLifetimeGold(db, true);
    expect(lifetime("inflated")).toBe(5 + 40);
    expect(lifetime("right")).toBe(5);
    expect(lifetime("gappy")).toBe(80);
    expect(await recomputeLifetimeGold(db, true)).toMatchObject({
      corrected: 0,
      alreadyRight: 2,
    });
  });

  it("ignores rows from before the wallet was created", async () => {
    member("returned", { balance: 5, lifetimeEarned: 105 }, [
      { amount: 5, reason: "daily" },
    ]);
    collection("GoldTransactions").documents.push({
      userId: "returned",
      guildId: "g",
      at: 50,
      amount: 100,
      reason: "daily",
    });
    await recomputeLifetimeGold(db, true);
    expect(lifetime("returned")).toBe(5);
  });
});
