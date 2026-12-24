import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BOT_ID,
  balance,
  collection,
  giveWallet,
  ledger,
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
  claimDaily,
  fetchGoldLeaderboard,
  fetchLiveStreak,
  fetchWallet,
  seedHoard,
} = await import("../goldRepository.ts");
const { DAILY_BASE_GOLD, DAILY_COOLDOWN_MS } = await import("../goldMath.ts");

const HOUR = 3_600_000;
const NAMES = { username: "a", displayName: "A" };

let guild: FakeGuild;

const claim = (userId: string) => claimDaily(guild.id, userId, NAMES);

/** Claimed `hours` ago, on a five-day streak. */
function claimedAgo(hours: number) {
  Object.assign(wallet("11")!, {
    lastDailyAt: Date.now() - hours * HOUR,
    dailyStreak: 5,
    bestDailyStreak: 9,
  });
}

const liveStreak = async () =>
  fetchLiveStreak(guild.id, (await fetchWallet(guild.id, "11"))!);

function chatted(day: string) {
  collection("GoldActivityDaily").documents.push({
    guildId: guild.id,
    userId: "11",
    day,
    countedMessages: 1,
  });
}

beforeEach(() => {
  ({ guild } = startOver());
  vi.setSystemTime(new Date("2030-03-10T12:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the daily claim", () => {
  it("pays a first claim once when it is made twice at once", async () => {
    const claims = await Promise.all([claim("77"), claim("77")]);
    expect(claims.filter(({ claimed }) => claimed)).toHaveLength(1);
    expect(balance("77")).toBe(DAILY_BASE_GOLD);
  });

  it("tells the losing half of a double claim when the next one is", async () => {
    const claims = await Promise.all([claim("11"), claim("11")]);
    const refused = claims.find(({ claimed }) => !claimed)!;
    expect(refused.nextClaimAt).toBe(Date.now() + DAILY_COOLDOWN_MS);
  });

  it("still pays when chat gold creates the wallet at the same moment", async () => {
    const wallets = collection("GoldWallets");
    vi.spyOn(wallets, "findOneAndUpdate").mockImplementationOnce(async () => {
      giveWallet("77", 2);
      throw Object.assign(new Error("E11000"), { code: 11000 });
    });
    expect((await claim("77")).claimed).toBe(true);
    expect(balance("77")).toBe(2 + DAILY_BASE_GOLD);
    expect(ledger("daily")).toHaveLength(1);
  });
});

describe("a streak", () => {
  it("is alive as long as the next claim would continue it", async () => {
    claimedAgo(47);
    expect(await liveStreak()).toBe(5);
    claimedAgo(49);
    expect(await liveStreak()).toBe(0);
  });

  it("is kept by chatting on every skipped day", async () => {
    claimedAgo(72);
    chatted("2030-03-08");
    expect(await liveStreak()).toBe(0);
    chatted("2030-03-09");
    expect(await liveStreak()).toBe(5);
  });

  it("is not on the leaderboard once it has lapsed", async () => {
    claimedAgo(49);
    const { entries } = await fetchGoldLeaderboard(guild.id);
    expect(entries.find(({ userId }) => userId === "11")?.dailyStreak).toBe(0);
    claimedAgo(20);
    const { entries: later } = await fetchGoldLeaderboard(guild.id);
    expect(later.find(({ userId }) => userId === "11")?.dailyStreak).toBe(5);
  });
});

describe("a streak that chat kept alive", () => {
  it("is on the leaderboard too", async () => {
    claimedAgo(72);
    chatted("2030-03-08");
    chatted("2030-03-09");
    const { entries } = await fetchGoldLeaderboard(guild.id);
    expect(entries.find(({ userId }) => userId === "11")?.dailyStreak).toBe(5);
    expect(await claim("11")).toMatchObject({ claimed: true, streak: 6 });
  });

  it("is not lost by a claim that cannot read the chat", async () => {
    claimedAgo(72);
    chatted("2030-03-08");
    chatted("2030-03-09");
    collection("GoldActivityDaily").fail("countDocuments");
    await expect(claim("11")).rejects.toThrow("simulated Mongo failure");
    expect(balance("11")).toBe(100);
    expect(await claim("11")).toMatchObject({ claimed: true, streak: 6 });
  });

  it("leaves the rest of the leaderboard readable when it cannot be told", async () => {
    claimedAgo(72);
    chatted("2030-03-08");
    collection("GoldActivityDaily").fail("countDocuments");
    const { entries } = await fetchGoldLeaderboard(guild.id);
    expect(entries.find(({ userId }) => userId === "11")).toMatchObject({
      balance: 100,
      dailyStreak: 0,
    });
  });
});

describe("the starting hoard", () => {
  const seed = () => seedHoard(guild.id, BOT_ID, 100, NAMES);

  it("is paid in once, also when gold reached the wolf first", async () => {
    giveWallet(BOT_ID, 7);
    await Promise.all([seed(), seed()]);
    await seed();
    expect(balance(BOT_ID)).toBe(107);
    expect(wallet(BOT_ID)?.lifetimeEarned).toBe(0);
  });

  it("is not paid again to a hoard the ledger says was seeded", async () => {
    giveWallet(BOT_ID, 40);
    collection("GoldTransactions").documents.push({
      guildId: guild.id,
      userId: BOT_ID,
      reason: "lupos_hoard_seed",
      at: 5,
    });
    await seed();
    expect(balance(BOT_ID)).toBe(40);
    expect(wallet(BOT_ID)?.hoardSeeded).toBe(true);
  });
});
