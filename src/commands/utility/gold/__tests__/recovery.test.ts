import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  balance,
  collection,
  hello,
  openHolds,
  playBeforeRestart,
  runCommand,
  settle,
  startOver,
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

const { executeDeathrollRoyale } = await import("../../deathroll/royale.ts");
const { takeStake } = await import("../goldEscrow.ts");
const { startGoldRecovery } = await import("../recovery.ts");

let guild: FakeGuild;
let alice: FakeMember;

/** Alice hosts a royale for 50g, and Bob is paying a ransom of 10g. */
async function goldInTheAir() {
  await runCommand(executeDeathrollRoyale, alice, { integers: { wager: 50 } });
  await takeStake(
    guild.id,
    { userId: "12", stakeKey: "r", amount: 10 },
    "ransom",
    "ransom_refund",
    {},
  );
}

beforeEach(() => {
  ({ guild, alice } = startOver());
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the recovery at the start of the bot", () => {
  it("returns the stakes of games and of ransoms", async () => {
    await playBeforeRestart(goldInTheAir);
    startGoldRecovery(guild.asClient());
    await settle();
    expect([balance("11"), balance("12")]).toEqual([100, 100]);
  });

  it("tries again by itself when Mongo is not there yet", async () => {
    await playBeforeRestart(goldInTheAir);
    collection("DeathrollRoyaleActiveGames").fail("find");
    collection("GoldWallets").fail("find", 3);
    startGoldRecovery(guild.asClient());
    await settle();
    expect([balance("11"), balance("12")]).toEqual([50, 90]);

    await vi.advanceTimersByTimeAsync(5_000);
    expect([balance("11"), balance("12")]).toEqual([100, 100]);
    expect(openHolds()).toEqual([]);
  });

  it("says that a standalone Mongo moves no gold, and stops nothing", async () => {
    await playBeforeRestart(goldInTheAir);
    const complaint = expect.stringContaining("standalone server");
    delete hello.setName;
    startGoldRecovery(guild.asClient());
    await settle();
    expect(console.error).toHaveBeenCalledWith(complaint);
    expect([balance("11"), balance("12")]).toEqual([100, 100]);
  });

  it.each([{ setName: "rs0" }, { msg: "isdbgrid" }])(
    "says nothing of transactions to a Mongo that has them: %o",
    async (answer) => {
      delete hello.setName;
      Object.assign(hello, answer);
      startGoldRecovery(guild.asClient());
      await settle();
      expect(console.error).not.toHaveBeenCalled();
    },
  );

  it("returns a ransom while a game cannot be settled", async () => {
    await playBeforeRestart(goldInTheAir);
    collection("DeathrollRoyaleActiveGames").fail("find", 100);
    startGoldRecovery(guild.asClient());
    await vi.advanceTimersByTimeAsync(60_000);
    expect([balance("11"), balance("12")]).toEqual([50, 100]);
  });
});
