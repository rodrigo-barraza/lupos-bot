import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHANNEL_ID,
  balance,
  click,
  collection,
  posted,
  rigRandom,
  runCommand,
  settle,
  startOver,
} from "./support/gameHarness.ts";
import type {
  FakeGuild,
  FakeMember,
  FakeMessage,
} from "./support/gameHarness.ts";

vi.mock(
  "#root/services/MongoService.ts",
  async () => (await import("./support/gameHarness.ts")).mongoServiceMock,
);

const { default: guesswho } = await import("../guesswho.ts");

const PUBLIC = "public";
const PRIVATE = "private";
const AUTHOR = "500";
const DECOYS = ["501", "502", "503", "504", "505", "506", "507"];
const QUOTE = "a quote that is long enough\nand has a second line";

let guild: FakeGuild;
let alice: FakeMember;
let bob: FakeMember;

function archive(
  authorId: string,
  content: string,
  extra: Record<string, unknown> = {},
) {
  collection("Messages").documents.push({
    id: `m-${authorId}`,
    guildId: guild.id,
    channelId: CHANNEL_ID,
    author: { id: authorId, username: `user-${authorId}` },
    content,
    createdTimestamp: Date.now() - 1000,
    ...extra,
  });
}

/** Seven others who can be named; too short to be quoted. */
function archiveDecoys(extra: Record<string, unknown> = {}) {
  for (const id of DECOYS) archive(id, "short", extra);
}

const play = () => runCommand(guesswho.execute, alice);

async function round() {
  archive(AUTHOR, QUOTE);
  archiveDecoys();
  return play();
}

const embed = (message: FakeMessage) => message.embeds[0].data;
const field = (message: FakeMessage, name: string) =>
  embed(message).fields?.find((entry) => entry.name.includes(name))?.value;

beforeEach(() => {
  ({ guild, alice, bob } = startOver());
  guild.addChannel(PUBLIC, true);
  guild.addChannel(PRIVATE, false);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("whom /guesswho quotes and names", () => {
  it("quotes every line as a quote", async () => {
    expect(embed(await round()).description).toContain(
      "> a quote that is long enough\n> and has a second line",
    );
  });

  it("refuses to play where not everyone can read", async () => {
    guild.channel.isPublic = false;
    const message = await round();
    expect(message.content).toContain("a channel everyone here can read");
    expect(message.embeds).toEqual([]);
  });

  it("never quotes a deleted message", async () => {
    archive(AUTHOR, QUOTE, { isDeleted: true });
    archiveDecoys();
    expect((await play()).content).toContain("No suitable messages");
  });

  it("fills up the names from other public channels", async () => {
    archive(AUTHOR, QUOTE);
    archiveDecoys({ channelId: PUBLIC });
    expect(embed(await play()).title).toContain("Guess Who?");
  });

  it.each([
    ["a channel not everyone can read", { channelId: PRIVATE }],
    ["deleted messages", { channelId: PUBLIC, isDeleted: true }],
  ])("names nobody from %s", async (_where, extra) => {
    archive(AUTHOR, QUOTE);
    archiveDecoys(extra);
    expect((await play()).content).toContain("Not enough active users");
  });
});

describe("a round", () => {
  const score = (userId: string) =>
    collection("GuessWhoGameScore").documents.find(
      (document) => document.userId === userId,
    )?.score;

  it("counts a guess once when it is clicked twice", async () => {
    const message = await round();
    click(bob, message, DECOYS[0]);
    const again = click(bob, message, DECOYS[1])!;
    await settle();
    expect(again[0]).toContain("already made a guess");
    expect(score("12")).toBe(-2);
  });

  it("lets a member guess again when their guess was not saved", async () => {
    const message = await round();
    collection("GuessWhoGameScore").fail("findOneAndUpdate");
    const lost = click(bob, message, DECOYS[0])!;
    await settle();
    expect(lost[0]).toContain("try again");
    click(bob, message, AUTHOR);
    await settle();
    expect(score("12")).toBe(1);
  });

  it("pays a right guess, and shows the score of that moment", async () => {
    const message = await round();
    click(bob, message, AUTHOR);
    await settle();
    expect(balance("12")).toBeGreaterThan(100);
    expect(field(message, "Winner")).toBe("<@12> (+1 → **1** points)");
    expect(embed(message).title).toContain("ENDED");
  });

  it("ends in time however much was guessed", async () => {
    const message = await round();
    rigRandom();
    for (let player = 0; player < 60; player++) {
      click(guild.join(`6${player}`), message, DECOYS[player % 6]);
      await settle();
    }
    await vi.advanceTimersByTimeAsync(60_000);
    expect(embed(message).title).toContain("ENDED");
    const log = field(message, "Guess Log")!;
    expect(log.length).toBeLessThanOrEqual(1024);
    expect(log).toMatch(/^-# \+\d+ earlier guesses\n/);
    expect(log).toContain("60. <@659>");
  });

  it("is not posted again when its message is deleted", async () => {
    const message = await round();
    await message.delete();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(posted).toEqual([message]);
  });
});
