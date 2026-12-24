import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  balance,
  collection,
  discordFailures,
  openHolds,
  playBeforeRestart,
  runCommand,
  startOver,
  wallet,
} from "./support/gameHarness.ts";
import type { FakeGuild, FakeMember } from "./support/gameHarness.ts";

vi.mock(
  "#root/services/MongoService.ts",
  async () => (await import("./support/gameHarness.ts")).mongoServiceMock,
);

const { default: gold } = await import("../gold.ts");
const { tryTimeoutMember } = await import("../commandUtils.ts");

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let guild: FakeGuild;
let alice: FakeMember;
let bob: FakeMember;
let carol: FakeMember;

const run = (
  member: FakeMember,
  subcommand: string,
  user?: FakeMember,
  amount?: number,
) =>
  runCommand(gold.execute, member, {
    subcommand,
    users: user ? { user } : {},
    integers: amount ? { amount } : {},
  });

/** Bob loses a game: five minutes, on the bot's record. */
async function bobLosesAGame() {
  await tryTimeoutMember(
    bob as unknown as Parameters<typeof tryTimeoutMember>[0],
    5 * MINUTE,
    "Lost a deathroll",
  );
}

beforeEach(() => {
  ({ guild, alice, bob, carol } = startOver());
});

afterEach(() => {
  vi.useRealTimers();
});

describe("/gold balance", () => {
  const description = async () =>
    (await run(alice, "balance")).embeds[0].data.description;

  it("shows a streak only while the next claim would continue it", async () => {
    const claimed = { dailyStreak: 6, bestDailyStreak: 6 };
    Object.assign(wallet("11")!, claimed, { lastDailyAt: Date.now() - HOUR });
    expect(await description()).toContain("🔥×6");
    wallet("11")!.lastDailyAt = Date.now() - 24 * 7 * HOUR;
    expect(await description()).not.toContain("🔥");
  });
});

describe("/gold daily", () => {
  it("names the bonus it paid", async () => {
    Object.assign(wallet("11")!, {
      dailyStreak: 40,
      lastDailyAt: Date.now() - 25 * HOUR,
    });
    const { content } = await run(alice, "daily");
    const [, claimed] = content.match(/claimed \*\*\D*(\d+)g/)!;
    const [, bonus] = content.match(/\+(\d+)g bonus/)!;
    expect(balance("11")).toBe(100 + Number(claimed));

    const { content: first } = await run(bob, "daily");
    const [, base] = first.match(/claimed \*\*\D*(\d+)g/)!;
    expect(Number(claimed)).toBe(Number(base) + Number(bonus));
  });
});

describe("/gold give", () => {
  it("moves the gold", async () => {
    const { content } = await run(alice, "give", bob, 30);
    expect(content).toContain("Your balance: 🪙 70g");
    expect([balance("11"), balance("12")]).toEqual([70, 130]);
    expect(wallet("12")?.lifetimeEarned).toBe(0);
  });

  it("says when it has not arrived yet, and it does arrive", async () => {
    collection("GoldWallets").fail("findOneAndUpdate", 1, "before", 1);
    const { content } = await run(alice, "give", bob, 30);
    expect(content).toContain("will reach them shortly");
    expect([balance("11"), balance("12")]).toEqual([70, 100]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect([balance("11"), balance("12")]).toEqual([70, 130]);
  });
});

describe("/gold ransom", () => {
  it("frees a member and takes the gold once", async () => {
    await bobLosesAGame();
    const { content } = await run(alice, "ransom", bob);
    expect(content).toContain("to ransom <@12>");
    expect(bob.timeouts).toEqual([5 * MINUTE, null]);
    expect(balance("11")).toBeLessThan(100);
    expect(openHolds()).toEqual([]);
  });

  it("returns the gold when the timeout cannot be lifted", async () => {
    await bobLosesAGame();
    discordFailures.timeout = 1;
    const { content } = await run(alice, "ransom", bob);
    expect(content).toContain("your gold was refunded");
    expect(balance("11")).toBe(100);
    expect(wallet("11")?.lifetimeEarned).toBe(0);
  });

  it("lets one of two members pay", async () => {
    await bobLosesAGame();
    const [first, second] = await Promise.all([
      run(alice, "ransom", bob),
      run(carol, "ransom", bob),
    ]);
    expect(first.content).toContain("to ransom <@12>");
    expect(second.content).toContain("already paying");
    expect(balance("13")).toBe(100);
    expect(bob.timeouts).toEqual([5 * MINUTE, null]);
  });

  it("never lifts a moderator's timeout, shorter or longer", async () => {
    await bobLosesAGame();
    for (const duration of [2 * MINUTE, HOUR]) {
      bob.timeOutByModerator(duration);
      const { content } = await run(alice, "ransom", bob);
      expect(content).toContain("moderator's justice");
    }
    expect(balance("11")).toBe(100);
    expect(bob.timeouts).toEqual([5 * MINUTE]);
  });

  it("gives the gold back when the bot restarts in the middle", async () => {
    await playBeforeRestart(async () => {
      await bobLosesAGame();
      discordFailures.timeout = 1;
      collection("GoldWallets").fail("findOneAndUpdate", 1, "before", 1);
      await run(alice, "ransom", bob);
    });
    expect(balance("11")).toBeLessThan(100);
    const { default: ActivityGold } = await import("../gold/activityGold.ts");
    ActivityGold.startVoiceGoldSweep(guild.asClient());
    await vi.advanceTimersByTimeAsync(1);
    expect(balance("11")).toBe(100);
  });
});

describe("/gold leaderboard", () => {
  it("shows no lapsed streak", async () => {
    for (const [id, days] of [
      ["11", 1],
      ["12", 9],
    ] as const) {
      Object.assign(wallet(id)!, {
        dailyStreak: 4,
        lastDailyAt: Date.now() - days * 24 * HOUR,
      });
    }
    const { embeds } = await run(alice, "leaderboard");
    expect(embeds[0].data.description?.match(/🔥×4/g)).toHaveLength(1);
  });
});
