import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  balance,
  collection,
  discordFailures,
  failCommit,
  openHolds,
  playBeforeRestart,
  runCommand,
  settle,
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
const { startGoldRecovery } = await import("../gold/recovery.ts");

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

  it("shows the picture they go by in this server", async () => {
    const [embed] = (await run(alice, "balance")).embeds;
    expect(embed.data.thumbnail?.url).toBe(
      "https://example.com/server-avatar.png",
    );
  });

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

  it("fails for good when it fails", async () => {
    collection("GoldWallets").fail("findOneAndUpdate", 1, "before", 1);
    const { content } = await run(alice, "give", bob, 30);
    expect(content).toContain("Something went wrong with the transfer");
    startGoldRecovery(guild.asClient());
    await vi.advanceTimersByTimeAsync(HOUR);
    expect([balance("11"), balance("12")]).toEqual([100, 100]);
  });

  it("says that it may have gone through when nobody can tell", async () => {
    failCommit("after");
    collection("GoldReceipts").fail("insertOne", 1, "before", 1);
    const { content } = await run(alice, "give", bob, 30);
    expect(content).toContain("may or may not have gone through");
    expect(content).toContain("/gold balance before you send it again");
    await vi.advanceTimersByTimeAsync(HOUR);
    expect([balance("11"), balance("12")]).toEqual([70, 130]);
  });

  it("knows the recipient by their name in the guild", async () => {
    guild.join("77").displayName = "Nickname";
    await run(alice, "give", await guild.members.fetch("77"), 5);
    expect(wallet("77")?.displayName).toBe("Nickname");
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

  it("spares a moderator's timeout that ends when the game's would", async () => {
    await bobLosesAGame();
    bob.timeOutByModerator(5 * MINUTE + 1);
    const { content } = await run(alice, "ransom", bob);
    expect(content).toContain("moderator's justice");
    expect(balance("11")).toBe(100);
  });

  /** Alice pays, and `meanwhile` happens before Mongo has answered. */
  async function ransomDuring(meanwhile: () => void) {
    collection("GoldWallets").delay("findOneAndUpdate", 1_000);
    const ransom = run(alice, "ransom", bob);
    await settle();
    meanwhile();
    await vi.advanceTimersByTimeAsync(1_000);
    return (await ransom).content;
  }

  it("lifts no timeout a moderator set while the gold was taken", async () => {
    await bobLosesAGame();
    let until = 0;
    const content = await ransomDuring(() => {
      until = bob.timeOutByModerator(24 * HOUR);
    });
    expect(content).toContain("A moderator has changed that timeout");
    expect(content).toContain("your gold was refunded");
    expect(bob.communicationDisabledUntilTimestamp).toBe(until);
    expect(balance("11")).toBe(100);
    expect(openHolds()).toEqual([]);
  });

  it("takes nothing for a member who is free by the time it is paid", async () => {
    await bobLosesAGame();
    const content = await ransomDuring(() => void bob.timeout(null));
    expect(content).toContain("<@12> is free already — your gold was refunded");
    expect(balance("11")).toBe(100);
  });

  it("gives the gold back when the bot restarts in the middle", async () => {
    await playBeforeRestart(async () => {
      await bobLosesAGame();
      discordFailures.timeout = 1;
      collection("GoldWallets").fail("findOneAndUpdate", 1, "before", 1);
      await run(alice, "ransom", bob);
    });
    expect(balance("11")).toBeLessThan(100);
    startGoldRecovery(guild.asClient());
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
