import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  balance,
  collection,
  mongoServiceMock,
  startOver,
} from "../../__tests__/support/gameHarness.ts";
import type { FakeGuild } from "../../__tests__/support/gameHarness.ts";

const FAILED = { ok: false, error: "failed" };

/** On a busy machine, loading the modules again takes longer than a test may. */
const LOADING_MS = 60_000;

let guild: FakeGuild;
let moveGold: typeof import("../goldEscrow.ts").moveGold;

/** 30g from Alice to Bob, by a gold module that each test has to itself. */
const gift = (key: string) =>
  moveGold(guild.id, { userId: "11" }, "gift_sent", key, [
    { userId: "12", amount: 30, reason: "gift_received" },
  ]);

beforeEach(async () => {
  vi.resetModules();
  vi.doMock("#root/services/MongoService.ts", () => mongoServiceMock);
  ({ guild } = startOver());
  ({ moveGold } = await import("../goldEscrow.ts"));
}, LOADING_MS);

afterEach(() => {
  vi.useRealTimers();
});

describe("the indexes gold needs", () => {
  it("lets no gold move while a unique one cannot be made, and tries again", async () => {
    collection("GoldWallets").fail("createIndex");
    expect(await Promise.all([gift("a"), gift("b")])).toEqual([FAILED, FAILED]);
    expect([balance("11"), balance("12")]).toEqual([100, 100]);

    expect(await gift("c")).toMatchObject({ ok: true });
    expect([balance("11"), balance("12")]).toEqual([70, 130]);
  });

  it("does without one that only makes reading faster, and says so", async () => {
    collection("GoldWallets").fail("createIndex", 1, "before", 1);
    expect(await gift("a")).toMatchObject({ ok: true });
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("an index of GoldWallets"),
      "simulated Mongo failure",
    );
  });
});

describe("a movement whose answer was lost", () => {
  /** Its receipt cannot be written, because Mongo knows one already. */
  function receiptIsTaken() {
    const receipts = collection("GoldReceipts");
    collection("GoldWallets").fail("findOneAndUpdate");
    vi.spyOn(receipts, "insertOne").mockRejectedValueOnce(
      Object.assign(new Error("E11000"), { code: 11000 }),
    );
    return vi.spyOn(receipts, "findOne");
  }

  it("is unknown while the receipt that is said to be there is not found", async () => {
    const read = receiptIsTaken();
    expect(await gift("a")).toEqual({ ok: false, error: "unknown" });
    expect(read).toHaveBeenLastCalledWith(
      { _id: "a" },
      expect.objectContaining({
        readConcern: "majority",
        readPreference: "primary",
      }),
    );
  });
});
