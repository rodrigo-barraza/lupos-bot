// The line under a reply: read from what was written down, so that it is
// right however the turn ended, and only the code can write one.

import {
  GUILD_ID,
  kept,
  lookOf,
  NOW,
  say,
  startTurn,
  VESPER,
} from "./support/lookScene.ts";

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
  sourceMessageId: say(VESPER, 1),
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

const SOURCE = attempt.sourceMessageId;

beforeEach(() => startTurn(VESPER));

describe("the receipt", () => {
  it("is silent when nothing was asked, and says so when it can't be read", async () => {
    const breakDown = () => {
      kept("PersonLookChanges").find = () => {
        throw new Error("no database");
      };
    };
    expect(await lookReceiptFor("41")).toBeNull();
    breakDown();
    expect(await lookReceiptFor(SOURCE)).toBeNull();
    startTurn(VESPER);
    await recordAttempt(attempt, async () => async () => {});
    expect(await lookReceiptFor(SOURCE)).toBe(
      "-# look not confirmed: ask Lupos to show it",
    );
  });

  it("never says kept of a look still being written", async () => {
    let fail = (_error: Error) => {};
    const telling = recordAttempt(
      attempt,
      async () => () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    );
    const isWriting = () =>
      expect(kept("PersonLookChanges").documents).toMatchObject([
        { outcome: "writing" },
      ]);
    await vi.waitFor(isWriting);
    expect(receiptOf(await settledAttempts(SOURCE, { waitMs: 0 }))).toBe(
      "-# look not confirmed yet: Vesper",
    );
    const settling = settledAttempts(SOURCE, { everyMs: 1 });
    fail(new Error("disk full"));
    await expect(telling).rejects.toThrow("disk full");
    const changes = await settling;
    expect(receiptOf(changes)).toBe(
      "-# look not kept: something went wrong on Lupos's side (Vesper)",
    );
    expect(changes[0].look).toBeUndefined();
  });

  it("isn't sure of a look that holds but was not written down as kept", async () => {
    const changes = kept("PersonLookChanges");
    const update = changes.updateOne.bind(changes);
    const confirming = vi
      .spyOn(changes, "updateOne")
      .mockImplementation(async (query: never, { $set }: never) => {
        if (($set as { outcome: string }).outcome === "kept") {
          throw new Error("no database");
        }
        return update(query, { $set } as never);
      });
    await expect(
      recordAttempt(attempt, async () => async () => "written"),
    ).resolves.toBe("written");
    confirming.mockRestore();
    expect(receiptOf(await settledAttempts(SOURCE, { waitMs: 0 }))).toBe(
      "-# look not confirmed yet: Vesper",
    );
  });

  it("tells of an unfinished change whatever was refused after it", () => {
    const refusals = Array.from({ length: 6 }, (_, index) =>
      change({ outcome: "refused", reason: `no ${index}` }),
    );
    const lines = receiptOf([change({ outcome: "writing" }), ...refusals])!;
    expect(lines.split("\n")).toHaveLength(6);
    expect(lines).toContain("not confirmed yet");
  });

  it("names everything kept, and the last five refusals", () => {
    const line = receiptOf([
      ...Array.from({ length: 7 }, (_, index) =>
        change({ outcome: "refused", reason: `no ${index}` }),
      ),
      ...Array.from({ length: 7 }, (_, index) =>
        change({ look: `idea ${index}` }),
      ),
    ]);
    const lines = line!.split("\n");
    expect(lines).toHaveLength(12);
    expect(lines[0]).toContain("no 2");
    expect(lines.at(-1)).toContain("idea 6");
  });

  it("calls off a change still being decided, which then writes nothing", async () => {
    let decide = () => {};
    const decided = new Promise<void>((resolve) => (decide = resolve));
    const telling = recordAttempt(attempt, async () => {
      await decided;
      return () =>
        updateLook(GUILD_ID, VESPER, (look) => ({ ...look, locked: true }));
    });
    const changes = await settledAttempts(SOURCE, { waitMs: 0 });
    expect(receiptOf(changes)).toBe(
      "-# look not kept: it took too long (Vesper)",
    );
    decide();
    await expect(telling).rejects.toThrow("it took too long");
    expect(lookOf(VESPER)).toBeUndefined();
    expect(await lookReceiptFor(SOURCE)).toBe(
      "-# look not kept: it took too long (Vesper)",
    );
  });

  it("says a change failed when its write did", async () => {
    await expect(
      recordAttempt(attempt, async () => async () => {
        throw new Error("disk full");
      }),
    ).rejects.toThrow("disk full");
    expect(await lookReceiptFor(SOURCE)).toBe(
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
