// ============================================================
// luposAgentGold.test.ts — the wolf's gifts and muggings: the daily caps,
// and that no gold is lost or made when Mongo or the hoard fails
// ============================================================
// Whoever Lupos is answering can set off at most five gold actions
// (gifts and mugs together) per UTC day per guild. The allowance lives
// in Mongo next to the per-target caps and is spent by the transaction
// that moves the gold, so an action that moves none costs none.
// ============================================================

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Client, Guild } from "discord.js";
import {
  collection,
  failCommit,
  resetMongo,
} from "../../__tests__/support/walletMongo.ts";

vi.mock(
  "#root/services/MongoService.ts",
  async () =>
    (await import("../../__tests__/support/walletMongo.ts")).mongoServiceMock,
);

const {
  LUPOS_GOLD_ACTIONS_PER_REQUESTER_PER_DAY,
  luposGiveGold,
  luposMugGold,
} = await import("#root/commands/utility/gold/luposAgentGold.ts");

const GUILD_ID = "100000000000000001";
const OTHER_GUILD_ID = "100000000000000002";
const BOT_ID = "300000000000000099";
const REQUESTER_ID = "300000000000000001";
const OTHER_REQUESTER_ID = "300000000000000002";
const BOT_TARGET_ID = "300000000000000098";

const targetId = (index: number) => `31000000000000000${index}`;

const wallets = () => collection("GoldWallets");

const findWallet = (userId: string, guildId = GUILD_ID) =>
  wallets().documents.find(
    (doc) => doc.guildId === guildId && doc.userId === userId,
  );

function giveWallet(userId: string, balance: number, extra = {}) {
  wallets().documents.push({ guildId: GUILD_ID, userId, balance, ...extra });
}

function makeGuild(id = GUILD_ID) {
  return {
    id,
    members: {
      fetch: vi.fn(async (userId: string) => ({
        displayName: `member-${userId.slice(-2)}`,
        user: {
          username: `user-${userId.slice(-2)}`,
          bot: userId === BOT_TARGET_ID,
        },
      })),
    },
  } as unknown as Guild;
}

const client = { user: { id: BOT_ID } } as unknown as Client;

function give(guild: Guild, target: string, requester?: string) {
  return luposGiveGold(client, guild, target, 3, undefined, requester);
}

function mug(guild: Guild, target: string, requester?: string) {
  return luposMugGold(
    client,
    guild,
    undefined,
    target,
    2,
    undefined,
    requester,
  );
}

function requesterDoc(guildId = GUILD_ID, requesterId = REQUESTER_ID) {
  return collection("LuposGoldRequesterDailyActions").documents.find(
    (doc) => doc.guildId === guildId && doc.requesterId === requesterId,
  );
}

beforeEach(() => {
  resetMongo();
  vi.useFakeTimers({ now: new Date("2026-09-22T12:00:00Z"), toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("per-requester gold-action cap", () => {
  it("is five per day, gifts and mugs combined", async () => {
    expect(LUPOS_GOLD_ACTIONS_PER_REQUESTER_PER_DAY).toBe(5);
    const guild = makeGuild();
    for (let index = 0; index < 3; index++) {
      expect((await give(guild, targetId(index), REQUESTER_ID)).ok).toBe(true);
    }
    for (let index = 3; index < 5; index++) {
      giveWallet(targetId(index), 10);
      expect((await mug(guild, targetId(index), REQUESTER_ID)).ok).toBe(true);
    }

    const sixth = await give(guild, targetId(6), REQUESTER_ID);
    expect(sixth).toMatchObject({ ok: false, reason: "requester_cap" });
    expect(sixth.summary).toMatch(/5 times today/);
    giveWallet(targetId(7), 10);
    expect(await mug(guild, targetId(7), REQUESTER_ID)).toMatchObject({
      reason: "requester_cap",
    });
    expect(requesterDoc()?.actions).toBe(5);
  });

  it("is per requester and per guild", async () => {
    const guild = makeGuild();
    for (let index = 0; index < 5; index++) {
      await give(guild, targetId(index), REQUESTER_ID);
    }
    expect((await give(guild, targetId(5), REQUESTER_ID)).ok).toBe(false);
    expect((await give(guild, targetId(5), OTHER_REQUESTER_ID)).ok).toBe(true);
    expect(
      (await give(makeGuild(OTHER_GUILD_ID), targetId(5), REQUESTER_ID)).ok,
    ).toBe(true);
  });

  it("counts no action that moved no gold", async () => {
    const guild = makeGuild();
    // A broke victim, a bot target, and a target already gifted today:
    // none of them count.
    expect(await mug(guild, targetId(1), REQUESTER_ID)).toMatchObject({
      reason: "broke",
    });
    expect(await give(guild, BOT_TARGET_ID, REQUESTER_ID)).toMatchObject({
      reason: "target_is_bot",
    });
    expect((await give(guild, targetId(2), REQUESTER_ID)).ok).toBe(true);
    expect(await give(guild, targetId(2), REQUESTER_ID)).toMatchObject({
      reason: "daily_cap",
    });
    expect(requesterDoc()?.actions).toBe(1);

    for (let index = 3; index < 7; index++) {
      expect((await give(guild, targetId(index), REQUESTER_ID)).ok).toBe(true);
    }
    expect((await give(guild, targetId(8), REQUESTER_ID)).ok).toBe(false);
  });

  it("resets on the next UTC day", async () => {
    const guild = makeGuild();
    for (let index = 0; index < 5; index++) {
      await give(guild, targetId(index), REQUESTER_ID);
    }
    expect((await give(guild, targetId(5), REQUESTER_ID)).ok).toBe(false);
    vi.setSystemTime(new Date("2026-09-23T00:00:01Z"));
    expect((await give(guild, targetId(5), REQUESTER_ID)).ok).toBe(true);
  });

  it("does not apply without a requester (callers outside a Discord conversation)", async () => {
    const guild = makeGuild();
    for (let index = 0; index < 7; index++) {
      expect((await give(guild, targetId(index))).ok).toBe(true);
    }
    expect(collection("LuposGoldRequesterDailyActions").documents).toHaveLength(
      0,
    );
  });

  it("keeps the existing per-target caps", async () => {
    const guild = makeGuild();
    giveWallet(targetId(1), 100);
    for (let attempt = 0; attempt < 3; attempt++) {
      expect((await mug(guild, targetId(1), REQUESTER_ID)).ok).toBe(true);
    }
    expect(await mug(guild, targetId(1), REQUESTER_ID)).toMatchObject({
      reason: "daily_cap",
    });
    expect(requesterDoc()?.actions).toBe(3);
  });
});

describe("gold the wolf moves", () => {
  const goldActions = () =>
    collection("LuposGoldDailyActions").documents.find(
      (doc) => doc.targetId === targetId(1),
    );

  it("leaves today's gift for later when the hoard is empty", async () => {
    giveWallet(BOT_ID, 0, { hoardSeeded: true });
    const guild = makeGuild();
    expect(await give(guild, targetId(1), REQUESTER_ID)).toMatchObject({
      reason: "hoard_empty",
    });
    expect(goldActions()).toBeUndefined();
    findWallet(BOT_ID)!.balance = 10;
    expect((await give(guild, targetId(1), REQUESTER_ID)).ok).toBe(true);
  });

  it.each([
    ["the hoard does not pay it", 0],
    ["it does not reach the member", 1],
  ])("spends no gift and no gold when %s", async (_what, skip) => {
    giveWallet(BOT_ID, 10, { hoardSeeded: true });
    wallets().fail("findOneAndUpdate", 1, "before", skip);
    expect(await give(makeGuild(), targetId(1), REQUESTER_ID)).toMatchObject({
      reason: "failed",
    });
    expect([goldActions(), requesterDoc()]).toEqual([undefined, undefined]);
    expect(findWallet(BOT_ID)?.balance).toBe(10);
    expect(findWallet(targetId(1))).toBeUndefined();
  });

  it("spends no mugging when Mongo does not take it", async () => {
    giveWallet(BOT_ID, 10, { hoardSeeded: true });
    giveWallet(targetId(1), 5);
    wallets().fail("findOneAndUpdate");
    expect(await mug(makeGuild(), targetId(1))).toMatchObject({
      reason: "failed",
    });
    expect(goldActions()).toBeUndefined();
    expect(findWallet(targetId(1))?.balance).toBe(5);
  });

  it("tells the balances of the movement itself, not of a later look", async () => {
    giveWallet(BOT_ID, 10, { hoardSeeded: true });
    giveWallet(targetId(1), 5);
    // Mongo answers until the gold has moved, and tells no balance after.
    const ledger = collection("GoldTransactions");
    const insertOne = ledger.insertOne.bind(ledger);
    vi.spyOn(ledger, "insertOne").mockImplementation((...row) => {
      wallets().fail("findOne");
      return insertOne(...row);
    });
    expect(await give(makeGuild(), targetId(1), REQUESTER_ID)).toMatchObject({
      ok: true,
      targetBalance: 8,
      hoardBalance: 7,
    });
    wallets().faults.length = 0;
    vi.spyOn(Math, "random").mockReturnValueOnce(0.9);
    expect(await mug(makeGuild(), targetId(1), REQUESTER_ID)).toMatchObject({
      ok: true,
      victimBalance: 6,
      hoardBalance: 9,
    });
    expect(requesterDoc()?.actions).toBe(2);
  });

  it("does not say that nothing moved when nobody can tell", async () => {
    giveWallet(BOT_ID, 10, { hoardSeeded: true });
    failCommit("after");
    collection("GoldReceipts").fail("insertOne", 1, "before", 1);
    const gift = await give(makeGuild(), targetId(1));
    expect(gift).toMatchObject({ ok: false, reason: "unknown" });
    expect(gift.summary).toContain("may or may not have moved");
  });

  it("seeds the hoard also when the wolf was given gold first", async () => {
    giveWallet(BOT_ID, 4);
    await give(makeGuild(), targetId(1));
    expect(findWallet(BOT_ID)?.balance).toBe(104 - 3);
  });
});
