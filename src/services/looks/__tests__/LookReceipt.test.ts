// The line under a reply: read from what was written down, so that it is
// right however the turn ended, and only the code can write one.

import { GUILD_ID, kept, lookOf, NOW, VESPER } from "./support/lookScene.ts";

import type { LookChange } from "#root/services/looks/LookStore.ts";

const { recordAttempt, settledAttempts } = await import("../LookLedger.ts");
const { updateLook } = await import("../LookStore.ts");
const { lookReceiptFor, receiptOf, withoutReceipts } =
  await import("../LookReceipt.ts");

const attempt = {
  guildId: GUILD_ID,
  userId: VESPER,
  subjectName: "Vesper",
  requesterUserId: VESPER,
  sourceMessageId: "42",
  channelId: "6",
  action: "tell",
  part: "body" as const,
  look: "a wooden log",
};

const change = (overrides: Partial<LookChange>): LookChange => ({
  ...attempt,
  _id: "1",
  outcome: "kept",
  createdAt: new Date(NOW),
  ...overrides,
});

describe("the receipt", () => {
  it("is silent when nothing was asked, or it can't be read", async () => {
    expect(await lookReceiptFor("41")).toBeNull();
    kept("PersonLookChanges").find = () => {
      throw new Error("no database");
    };
    expect(await lookReceiptFor("42")).toBeNull();
  });

  it("calls off a change still being decided, which then writes nothing", async () => {
    let decide = () => {};
    const decided = new Promise<void>((resolve) => (decide = resolve));
    const telling = recordAttempt(attempt, async () => {
      await decided;
      return () =>
        updateLook(GUILD_ID, VESPER, (look) => ({ ...look, locked: true }));
    });
    const changes = await settledAttempts("42", { waitMs: 0 });
    expect(receiptOf(changes)).toBe(
      "-# look not kept: it took too long (Vesper)",
    );
    decide();
    await expect(telling).rejects.toThrow("it took too long");
    expect(lookOf(VESPER)).toBeUndefined();
    expect(await lookReceiptFor("42")).toBe(
      "-# look not kept: it took too long (Vesper)",
    );
  });

  it("says a change failed when its write did", async () => {
    await expect(
      recordAttempt(attempt, async () => async () => {
        throw new Error("disk full");
      }),
    ).rejects.toThrow("disk full");
    expect(await lookReceiptFor("42")).toBe(
      "-# look not kept: something went wrong on Lupos's side (Vesper)",
    );
  });

  it("can't ping, format or run over lines", () => {
    const line = receiptOf([
      change({ subjectName: "**<@1>** @everyone", look: "a\n# big `log`" }),
    ]);
    expect(line).toBe("-# look kept: everyone, body: a # big log");
  });
});

describe("a receipt he wrote himself", () => {
  it("is taken out of his words, and other small print is not", () => {
    expect(
      withoutReceipts(
        "Fine, a log.\n-# look kept: Vesper, body: a log\n-# not that I care",
      ),
    ).toBe("Fine, a log.\n-# not that I care");
    expect(withoutReceipts("your look kept me up all night")).toBe(
      "your look kept me up all night",
    );
  });
});
