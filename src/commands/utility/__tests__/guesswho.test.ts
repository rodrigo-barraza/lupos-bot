import { RESTJSONErrorCodes } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHANNEL_ID,
  balance,
  click,
  collection,
  discordDelays,
  discordFailures,
  failCommit,
  ledger,
  posted,
  refusal,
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
const { default: guesswholeaderboard } =
  await import("../guesswholeaderboard.ts");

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

  it("forgets a guess whose saving broke off half-way, and takes another", async () => {
    const message = await round();
    collection("GuessWhoGameScore").fail("findOneAndUpdate", 1, "after");
    const lost = click(bob, message, DECOYS[0])!;
    await settle();
    expect(lost[0]).toContain("try again");
    click(bob, message, AUTHOR);
    await settle();
    expect(score("12")).toBe(1);
  });

  it("counts a guess once whose answer was lost, and shows that one", async () => {
    const message = await round();
    failCommit("after");
    expect(click(bob, message, DECOYS[0])).toEqual([]);
    await settle();
    expect(score("12")).toBe(-2);
    click(bob, message, AUTHOR);
    await settle();
    expect(score("12")).toBe(-2);
    expect(field(message, "Guesses")).toContain(`~~user-${DECOYS[0]}~~`);
    expect(balance("12")).toBe(100);
  });

  /** The next guess is saved, and neither its answer nor its receipt arrives. */
  function loseTheAnswer() {
    failCommit("after");
    collection("GoldReceipts").fail("insertOne", 1, "before", 1);
  }

  it("names the winner whose last click nobody could answer", async () => {
    const message = await round();
    await vi.advanceTimersByTimeAsync(59_000);
    loseTheAnswer();
    const told = click(bob, message, AUTHOR)!;
    await settle();
    expect(told[0]).toContain("Can't tell whether your guess was saved");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(field(message, "Winner")).toBe("<@12> (+1 → **1** points)");
    expect(field(message, "Guess Log")).toContain("🪙 +");
    expect(ledger("guesswho_correct")).toHaveLength(1);
  });

  describe("whose last guess is still unknown at the reveal", () => {
    /** Mongo answers again when it is asked for the first time afterwards. */
    async function endInOutage(commit: "before" | "after", missedEdits = 0) {
      const message = await round();
      await vi.advanceTimersByTimeAsync(59_000);
      failCommit(commit);
      collection("GoldReceipts").fail("insertOne", 2, "before", 1);
      click(bob, message, AUTHOR);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(embed(message).title).toContain("ENDED");
      expect(field(message, "Time's Up")).toContain(`user-${AUTHOR}`);
      expect(field(message, "Pending")).toBe(
        "Couldn't tell yet whether <@12>'s guess was saved",
      );
      discordFailures.edit = missedEdits;
      await vi.advanceTimersByTimeAsync(5_000);
      if (missedEdits > 0) {
        expect(field(message, "Pending")).toBeDefined();
        await vi.advanceTimersByTimeAsync(10_000);
      }
      expect(field(message, "Pending")).toBeUndefined();
      return message;
    }

    it("names the winner as soon as the guess is known to be saved", async () => {
      const message = await endInOutage("after");
      expect(field(message, "Winner")).toBe("<@12> (+1 → **1** points)");
      expect(field(message, "Time's Up")).toBeUndefined();
      expect(ledger("guesswho_correct")).toHaveLength(1);
    });

    it("names the winner although Discord missed the first correction", async () => {
      const message = await endInOutage("after", 1);
      expect(field(message, "Winner")).toBe("<@12> (+1 → **1** points)");
      expect(posted).toEqual([message]);
    });

    it("drops the guess once it is known that it never was", async () => {
      const message = await endInOutage("before");
      expect(field(message, "Time's Up")).toContain(`user-${AUTHOR}`);
      expect(field(message, "Winner")).toBeUndefined();
      expect(score("12")).toBeUndefined();
    });
  });

  it("reveals the answer anew once its message takes no more edits", async () => {
    const message = await round();
    vi.spyOn(message, "edit").mockRejectedValue(
      refusal(RESTJSONErrorCodes.InvalidWebhookToken),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(posted).toHaveLength(2);
    expect(embed(posted[1]).title).toContain("ENDED");
    await vi.advanceTimersByTimeAsync(600_000);
    expect(posted).toHaveLength(2);
  });

  it("is not revealed twice when only the answer to its new message was lost", async () => {
    const message = await round();
    vi.spyOn(message, "edit").mockRejectedValue(
      refusal(RESTJSONErrorCodes.InvalidWebhookToken),
    );
    discordFailures.sendAnswer = 1;
    await vi.advanceTimersByTimeAsync(59_000);
    failCommit("after");
    collection("GoldReceipts").fail("insertOne", 2, "before", 1);
    click(bob, message, AUTHOR);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(field(posted[1], "Pending")).toBeDefined();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(posted).toHaveLength(2);
    expect(field(posted[1], "Pending")).toBeUndefined();
    expect(field(posted[1], "Winner")).toBe("<@12> (+1 → **1** points)");
  });

  it("is revealed in a thread that left the cache", async () => {
    const message = await round();
    guild.channel.isCached = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(embed(message).title).toContain("ENDED");
    expect(posted).toEqual([message]);
  });

  it("gives up once its channel is gone", async () => {
    await round();
    guild.channel.isCached = false;
    const fetch = vi
      .spyOn(guild.client.channels, "fetch")
      .mockRejectedValue(refusal(RESTJSONErrorCodes.UnknownChannel));
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(posted).toHaveLength(1);
  });

  it("goes by the guess that was saved when the next click asks for it", async () => {
    const message = await round();
    loseTheAnswer();
    click(bob, message, DECOYS[0]);
    await settle();
    click(bob, message, AUTHOR);
    await settle();
    expect(score("12")).toBe(-2);
    expect(field(message, "Guesses")).toContain(`~~user-${DECOYS[0]}~~`);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(field(message, "Guess Log")).not.toContain("2.");
  });

  it("asks for another guess once Discord has taken the click", async () => {
    const message = await round();
    discordDelays.set("deferUpdate", 1_000);
    collection("GuessWhoGameScore").fail("findOneAndUpdate");
    const told = click(bob, message, AUTHOR)!;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(told[0]).toContain("try again");
  });

  it("ends although Discord never answers a click", async () => {
    const message = await round();
    discordDelays.set("deferUpdate", Infinity);
    collection("GuessWhoGameScore").fail("findOneAndUpdate");
    click(bob, message, AUTHOR);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(embed(message).title).toContain("ENDED");
  });

  it("promises no gold that was not paid, and takes the guess again", async () => {
    const message = await round();
    collection("GoldTransactions").fail("insertOne");
    const lost = click(bob, message, AUTHOR)!;
    await settle();
    expect(lost[0]).toContain("try again");
    expect(field(message, "Guess Log")).toBeUndefined();
    expect(score("12")).toBeUndefined();
    click(bob, message, AUTHOR);
    await settle();
    expect(score("12")).toBe(1);
    expect(ledger("guesswho_correct")).toHaveLength(1);
    expect(field(message, "Guess Log")).toContain("🪙 +");
  });

  it("names the winner whose guess was still being saved at the end", async () => {
    const message = await round();
    await vi.advanceTimersByTimeAsync(59_000);
    collection("GuessWhoGameScore").delay("findOneAndUpdate", 2_000);
    click(bob, message, AUTHOR);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(embed(message).title).not.toContain("ENDED");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(embed(message).title).toContain("ENDED");
    expect(field(message, "Winner")).toContain("<@12>");
    expect(field(message, "Time's Up")).toBeUndefined();
    expect(balance("12")).toBeGreaterThan(100);
  });

  it("says that all wrong names are out, whatever ended it", async () => {
    const message = await round();
    for (const [index, id] of DECOYS.entries()) {
      click(guild.join(`7${index}`), message, id);
      await settle();
    }
    expect(field(message, "Process of Elimination")).toContain(
      `it was **user-${AUTHOR}**`,
    );
  });

  it("shows a guess that took longer to save than Discord waits", async () => {
    const message = await round();
    collection("GuessWhoGameScore").delay("findOneAndUpdate", 4_000);
    click(bob, message, DECOYS[0]);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(field(message, "Guesses")).toContain(`~~user-${DECOYS[0]}~~`);
  });

  it("survives losing its message while a guess is saved", async () => {
    const message = await round();
    collection("GuessWhoGameScore").delay("findOneAndUpdate", 4_000);
    click(bob, message, DECOYS[0]);
    await settle();
    await message.delete();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(score("12")).toBe(-2);
    expect(posted).toEqual([message]);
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

describe("/guesswholeaderboard", () => {
  const stats = async (...scores: number[]) => {
    collection("GuessWhoGameScore").documents.push(
      ...scores.map((score, index) => ({
        userId: `8${index}`,
        username: `player-${index}`,
        guildId: guild.id,
        score,
      })),
    );
    return field(await runCommand(guesswholeaderboard.execute, alice), "Stats");
  };

  it("does not call its only player the worst one too", async () => {
    const lone = await stats(3);
    expect(lone).toContain("**Best:** player-0");
    expect(lone).not.toContain("Worst");
  });

  it("names the best and the worst of several", async () => {
    expect(await stats(3, -2)).toContain("**Worst:** player-1 (-2 pts)");
  });
});
