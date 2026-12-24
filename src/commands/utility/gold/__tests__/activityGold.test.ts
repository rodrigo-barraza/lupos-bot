import type { Client, Message, User } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  balance,
  collection,
  failCommit,
  ledger,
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

const { default: ActivityGold, VOICE_SWEEP_INTERVAL_MS } =
  await import("../activityGold.ts");
const {
  CHAT_GOLD_COOLDOWN_MS,
  HIGHLIGHT_BONUS_GOLD,
  REACTION_RECEIVED_DAILY_CAP,
  REACTION_RECEIVED_GOLD,
  VOICE_GOLD_DAILY_CAP,
} = await import("../goldMath.ts");

let guild: FakeGuild;
let alice: FakeMember;
let bob: FakeMember;

const wrote = (id: string, content = "hello there, everyone") =>
  ({
    id,
    guildId: guild.id,
    author: alice.user,
    member: alice,
    content,
    cleanContent: content,
    attachments: new Map(),
    stickers: new Map(),
  }) as unknown as Message;

const chat = (id: string) => ActivityGold.handleChatMessage(wrote(id));
const react = (id: string, reactor = bob) =>
  ActivityGold.handleReactionReceived({
    message: wrote(id),
    reactor: reactor.user as unknown as User,
  });

const today = () => ActivityGold.fetchTodayActivity(guild.id, "11");
const received = () => balance("11") - 100;

beforeEach(() => {
  ({ guild, alice, bob } = startOver());
  vi.setSystemTime(new Date("2030-03-10T12:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("chatting", () => {
  it("earns once when two listeners hear the same message", async () => {
    await Promise.all([chat("m1"), chat("m1")]);
    expect(received()).toBeGreaterThan(0);
    expect(ledger("chat_activity")).toHaveLength(1);
    expect((await today()).totalEarned).toBe(received());
  });

  it("earns at most once a minute", async () => {
    await Promise.all([chat("m1"), chat("m2")]);
    const first = received();
    await chat("m3");
    expect(received()).toBe(first);
    vi.advanceTimersByTime(CHAT_GOLD_COOLDOWN_MS);
    await chat("m4");
    expect(received()).toBeGreaterThan(first);
  });

  it("counts nothing that it could not pay", async () => {
    collection("GoldWallets").fail("findOneAndUpdate");
    await chat("m1");
    expect((await today()).totalEarned).toBe(0);
    await chat("m2");
    expect(received()).toBeGreaterThan(0);
    expect((await today()).totalEarned).toBe(received());
  });
});

describe("a reaction", () => {
  it("earns once per reactor, up to the day's cap", async () => {
    await react("m1");
    await react("m1");
    expect(received()).toBe(REACTION_RECEIVED_GOLD);
    for (let i = 0; i < REACTION_RECEIVED_DAILY_CAP + 3; i++) {
      await react(`other-${i}`);
    }
    expect(received()).toBe(REACTION_RECEIVED_DAILY_CAP);
    expect((await today()).reactionEarned).toBe(REACTION_RECEIVED_DAILY_CAP);
  });

  it("earns nothing again when it was paid before there were receipts", async () => {
    collection("GoldReactionCredits").documents.push({
      messageId: "m1",
      reactorId: "12",
    });
    await react("m1");
    expect(received()).toBe(0);
    await react("m2");
    expect(received()).toBe(REACTION_RECEIVED_GOLD);
  });

  it("is paid once when Mongo's answer was lost and it comes again", async () => {
    failCommit("after");
    await react("m1");
    await react("m1");
    expect(received()).toBe(REACTION_RECEIVED_GOLD);
  });
});

describe("a highlight", () => {
  it("earns its bonus once", async () => {
    await ActivityGold.grantHighlightBonus(wrote("m1"));
    await ActivityGold.grantHighlightBonus(wrote("m1"));
    expect(received()).toBe(HIGHLIGHT_BONUS_GOLD);
  });
});

describe("voice", () => {
  it("pays everyone in company by the minute, up to the day's cap", async () => {
    const inVoice = [alice, bob].map((member) => ({
      member,
      channelId: "v",
      deaf: false,
    }));
    const voiceStates = { cache: new Map(inVoice.entries()) };
    const guilds = { cache: new Map([["g", { id: guild.id, voiceStates }]]) };
    ActivityGold.startVoiceGoldSweep({ guilds } as unknown as Client);

    collection("GoldTransactions").fail("insertOne");
    await vi.advanceTimersByTimeAsync(VOICE_SWEEP_INTERVAL_MS);
    expect([balance("11"), balance("12")].sort()).toEqual([100, 101]);
    await vi.advanceTimersByTimeAsync(10 * VOICE_SWEEP_INTERVAL_MS);
    expect([balance("11"), balance("12")]).toEqual([
      100 + VOICE_GOLD_DAILY_CAP,
      100 + VOICE_GOLD_DAILY_CAP,
    ]);
    expect((await today()).voiceEarned).toBe(VOICE_GOLD_DAILY_CAP);
  });
});
