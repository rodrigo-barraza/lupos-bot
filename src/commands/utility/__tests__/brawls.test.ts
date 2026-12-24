import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BOT_ID,
  balance,
  collection,
  discordFailures,
  goldSupply,
  ledger,
  rigRandom,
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

const { default: beatup } = await import("../beatup.ts");
const { default: shock } = await import("../shock.ts");
const { startCooldown } =
  await import("#root/services/discord/CommandCooldowns.ts");
const { BEATUP_VICTIM_DROP_GOLD } = await import("../gold/goldMath.ts");

let guild: FakeGuild;
let alice: FakeMember;
let bob: FakeMember;
let carol: FakeMember;

/** The gold leaves the first wallet; the next one does not get it. */
const failOneCredit = () =>
  collection("GoldWallets").fail("findOneAndUpdate", 1, "before", 1);

beforeEach(() => {
  ({ guild, alice, bob, carol } = startOver());
});

afterEach(() => {
  vi.useRealTimers();
});

describe("/beatup", () => {
  let dave: FakeMember;
  const hit = (voter: FakeMember) =>
    runCommand(beatup.execute, voter, { users: { target: dave } });

  beforeEach(() => {
    dave = guild.join("14");
  });

  it("counts one hit and several in proper English", async () => {
    expect((await hit(alice)).content).toContain(
      "**2** more hits are required",
    );
    expect((await hit(bob)).content).toContain("**1** more hit is required");
  });

  it("moves all the loot to the voters, even when a credit fails", async () => {
    collection("GoldWallets").documents.push({
      userId: "14",
      guildId: guild.id,
      balance: 100,
    });
    await hit(alice);
    await hit(bob);
    failOneCredit();
    const { content } = await hit(carol);
    expect(content).toContain("as they go down");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(balance("14")).toBe(100 - BEATUP_VICTIM_DROP_GOLD);
    expect(goldSupply()).toBe(400);
  });

  it("refuses a member a moderator has timed out, before the vote counts", async () => {
    const until = dave.timeOutByModerator(10_000);
    expect((await hit(alice)).content).toContain("already timed out");
    expect(dave.communicationDisabledUntilTimestamp).toBe(until);
    expect(collection("BeatUpGameCooldowns").documents).toEqual([]);

    await vi.advanceTimersByTimeAsync(10_000);
    expect((await hit(alice)).content).toContain("more hits are required");
  });
});

describe("/shock", () => {
  /** The chances in the order the command draws them. */
  const NOBODY_ELSE = 0;
  const FIRST_MOVE = 0;
  const HIT = 0;
  const MISS = 0.999;
  const CRITICAL = 0;
  const NOT_CRITICAL = 0.5;
  /** The second move of the list hits at 85 or less. */
  const FALLIBLE_MOVE = 0.04;

  const run = () => runCommand(shock.execute, alice, { name: "shock" });

  it("scatters all that a miss drops, even when a credit fails", async () => {
    guild.channel.talkers = [bob, carol];
    failOneCredit();
    rigRandom(NOBODY_ELSE, FALLIBLE_MOVE, MISS);
    const { content } = await run();
    expect(content).toContain("In the fumble");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(balance("11")).toBeLessThan(100);
    expect(goldSupply()).toBe(300);
  });

  it("drops nothing when Mongo does not take it", async () => {
    guild.channel.talkers = [bob, carol];
    collection("GoldWallets").fail("findOneAndUpdate");
    rigRandom(NOBODY_ELSE, FALLIBLE_MOVE, MISS);
    const { content } = await run();
    expect(content).not.toContain("dropped");
    await vi.advanceTimersByTimeAsync(5_000);
    expect([balance("11"), balance("12"), balance("13")]).toEqual([
      100, 100, 100,
    ]);
  });

  it("pays a critical hit once, also when Mongo fails first", async () => {
    guild.channel.talkers = [bob];
    collection("GoldWallets").fail("findOneAndUpdate");
    rigRandom(NOBODY_ELSE, FIRST_MOVE, HIT, CRITICAL);
    const { content } = await run();
    expect(content).toContain("Critical bounty");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ledger("shock_crit_bonus")).toHaveLength(1);
    expect(ledger("shock_consolation")).toHaveLength(1);
  });

  it("burns what a lone shocker drops on themselves", async () => {
    guild.channel.talkers = [alice];
    rigRandom(NOBODY_ELSE, FIRST_MOVE, HIT, NOT_CRITICAL);
    const { content } = await run();
    await settle();
    expect(content).toContain("nobody was around");
    expect(balance("11")).toBeLessThan(100);
    expect(wallet(BOT_ID)).toBeUndefined();
  });

  it("costs no cooldown when there was nobody to shock", async () => {
    const use = { commandName: "shock", user: alice.user };
    startCooldown(use, 300);
    guild.channel.talkers = [bob];
    rigRandom(NOBODY_ELSE, FIRST_MOVE, HIT, NOT_CRITICAL);
    await run();
    expect(startCooldown(use, 300)).not.toBeNull();

    guild.channel.talkers = [];
    expect((await run()).content).toContain("No eligible users");
    expect(startCooldown(use, 300)).toBeNull();
  });

  it("does not claim a shock Discord refused", async () => {
    guild.channel.talkers = [bob];
    discordFailures.timeout = 1;
    rigRandom(NOBODY_ELSE, FIRST_MOVE, HIT, NOT_CRITICAL);
    expect((await run()).content).toContain("An error occurred");
    expect(bob.timeouts).toEqual([]);
  });
});
