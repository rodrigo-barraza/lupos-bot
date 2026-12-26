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

  describe("the loot", () => {
    async function beatUpDave() {
      collection("GoldWallets").documents.push({
        userId: "14",
        guildId: guild.id,
        balance: 100,
      });
      await hit(alice);
      await hit(bob);
      return hit(carol);
    }

    it("goes to the voters", async () => {
      expect((await beatUpDave()).content).toContain("as they go down");
      expect(balance("14")).toBe(100 - BEATUP_VICTIM_DROP_GOLD);
      expect(goldSupply()).toBe(400);
    });

    it("stays where it is, unmentioned, when a credit fails", async () => {
      failOneCredit();
      expect((await beatUpDave()).content).not.toContain("as they go down");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(balance("14")).toBe(100);
      expect(goldSupply()).toBe(400);
    });
  });

  it("refuses a member a moderator has timed out, before the vote counts", async () => {
    const until = dave.timeOutByModerator(10_000);
    expect((await hit(alice)).content).toContain("already timed out");
    expect(dave.communicationDisabledUntilTimestamp).toBe(until);
    expect(collection("BeatUpGameCooldowns").documents).toEqual([]);

    await vi.advanceTimersByTimeAsync(10_000);
    expect((await hit(alice)).content).toContain("more hits are required");
  });

  it("refuses whom nobody can beat up", async () => {
    const refusalFor = async (target: FakeMember | null) =>
      (await runCommand(beatup.execute, alice, { users: { target } })).content;

    expect(await refusalFor(alice)).toContain("can't beat yourself up");
    guild.ownerId = dave.id;
    expect(await refusalFor(dave)).toContain("the server owner");
    expect(collection("BeatUpGameVotes").documents).toEqual([]);
  });

  it("lets nobody vote twice within the hour", async () => {
    await hit(alice);
    expect((await hit(alice)).content).toContain("vote again in **1.0** hour");
  });

  it("leaves the beaten alone for an hour", async () => {
    await hit(alice);
    await hit(bob);
    const { content } = await hit(carol);
    expect(content).toContain(
      `<@${alice.id}>'s attack!\n<@${bob.id}>'s attack!`,
    );
    expect(content).toContain(`<@${carol.id}> used **`);
    expect(collection("BeatUpGameVotes").documents).toEqual([]);

    await vi.advanceTimersByTimeAsync(61_000);
    expect((await hit(guild.join("15"))).content).toContain(
      "was recently beaten up",
    );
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
  const shocks = () => collection("ShockGameStatistics").documents;

  it("scatters all that a miss drops", async () => {
    guild.channel.talkers = [bob, carol];
    rigRandom(NOBODY_ELSE, FALLIBLE_MOVE, MISS);
    const { content } = await run();
    expect(content).toContain("In the fumble");
    expect(balance("11")).toBeLessThan(100);
    expect(goldSupply()).toBe(300);
  });

  it("drops nothing when a credit fails", async () => {
    guild.channel.talkers = [bob, carol];
    failOneCredit();
    rigRandom(NOBODY_ELSE, FALLIBLE_MOVE, MISS);
    const { content } = await run();
    expect(content).not.toContain("dropped");
    await vi.advanceTimersByTimeAsync(5_000);
    expect([balance("11"), balance("12"), balance("13")]).toEqual([
      100, 100, 100,
    ]);
  });

  it("pays a critical hit and counts it", async () => {
    guild.channel.talkers = [bob];
    rigRandom(NOBODY_ELSE, FIRST_MOVE, HIT, CRITICAL);
    expect((await run()).content).toContain("Critical bounty");
    expect(ledger("shock_crit_bonus")).toHaveLength(1);
    expect(ledger("shock_consolation")).toHaveLength(1);
    expect(shocks()).toMatchObject([{ userId: "12", shockCount: 1 }]);
  });

  it("promises no bounty that was not paid", async () => {
    guild.channel.talkers = [bob];
    failOneCredit();
    rigRandom(NOBODY_ELSE, FIRST_MOVE, HIT, CRITICAL);
    const { content } = await run();
    expect(content).toContain("A critical hit!");
    expect(content).not.toContain("bounty");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(goldSupply()).toBe(300);
    expect(shocks()).toEqual([]);
  });

  it("tells of a shock whose statistics were lost", async () => {
    const use = { commandName: "shock", user: alice.user };
    startCooldown(use, 300);
    guild.channel.talkers = [bob];
    collection("ShockGameStatistics").fail("updateOne");
    collection("ShockGameStatistics").fail("findOneAndUpdate");
    rigRandom(NOBODY_ELSE, FIRST_MOVE, HIT, NOT_CRITICAL);
    expect((await run()).content).toContain("is paralyzed");
    expect(bob.timeouts).toHaveLength(1);
    expect(startCooldown(use, 300)).not.toBeNull();
  });

  it("does not call a pouch empty that it could not look into", async () => {
    guild.channel.talkers = [alice];
    collection("GoldWallets").fail("findOne");
    rigRandom(NOBODY_ELSE, FIRST_MOVE, HIT, NOT_CRITICAL);
    const { content } = await run();
    expect(content).toContain("hurt itself in its confusion");
    expect(content).not.toContain("💰");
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

  it("costs no cooldown when the recent messages cannot be read", async () => {
    const use = { commandName: "shock", user: alice.user };
    startCooldown(use, 300);
    vi.spyOn(guild.channel.messages, "fetch").mockRejectedValue(
      new Error("Discord is down"),
    );
    await expect(run()).rejects.toThrow("Discord is down");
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
