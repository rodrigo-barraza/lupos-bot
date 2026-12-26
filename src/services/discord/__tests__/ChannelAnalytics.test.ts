// The activity report on the console: which channels it counts, how far
// back it reads each one, and what it says about them.

import { ChannelType, Collection } from "discord.js";
import { DISCORD_CHANNELS } from "@rodrigo-barraza/utilities-library/taxonomy";

vi.mock("#root/config.ts", () => ({
  default: { GUILD_ID_PRIMARY: "guild" },
}));
vi.mock("#root/services/DiscordUtilityService.ts", () => ({ default: {} }));

const { default: ChannelAnalytics } = await import("../ChannelAnalytics.ts");

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();

interface Said {
  id: string;
  author: { id: string; username: string };
  createdTimestamp: number;
}

let nextId = 1;
const said = (username: string, daysAgo: number): Said => ({
  id: `m${nextId++}`,
  author: { id: `id-${username}`, username },
  createdTimestamp: NOW - daysAgo * DAY,
});

/** A text channel whose history is `messages`, newest first. */
function channel(
  id: string,
  messages: Said[],
  { category = "Chat", type = ChannelType.GuildText } = {},
) {
  const fetch = vi.fn(async (options: { limit: number; before?: string }) => {
    const start = options.before
      ? messages.findIndex(({ id }) => id === options.before) + 1
      : 0;
    const page = messages.slice(start, start + options.limit);
    return new Collection(page.map((message) => [message.id, message]));
  });
  return {
    id,
    name: id,
    type,
    parent: category ? { name: category } : null,
    messages: { fetch },
  };
}

type FakeChannel = ReturnType<typeof channel>;

/** Everything the report prints for a server with these channels. */
async function report(channels: FakeChannel[]) {
  const cache = new Collection(channels.map((entry) => [entry.id, entry]));
  const guild = { name: "guild", channels: { cache } };
  const client = {
    guilds: { cache: new Map([["guild", guild]]) },
    channels: { cache },
  };
  const running = ChannelAnalytics.displayAllChannelActivity(client as never);
  await vi.runAllTimersAsync();
  await running;
  return printed();
}

const printed = () =>
  vi.mocked(console.log).mock.calls.map((line) => line.join(" "));

/** The rows of the table whose header contains `title`. */
function rowsUnder(lines: string[], title: string): string[] {
  const header = lines.findIndex((line) => line.includes(title));
  // A line of dashes comes between the header and the first row.
  const rows = lines.slice(header + 2);
  const end = rows.findIndex((line) => !line.includes(" | "));
  return end === -1 ? rows : rows.slice(0, end);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the channels of the report", () => {
  it("are the text channels in a category that is not left out", async () => {
    const counted = channel("general", []);
    const leftOut = [
      channel("rules", [], { category: "Info" }),
      channel("loose", [], { category: "" }),
      channel("voice", [], { type: ChannelType.GuildVoice as never }),
      channel(DISCORD_CHANNELS.politics, []),
    ];
    const lines = await report([counted, ...leftOut]);
    expect(lines).toContain(
      "[CHANNELS] Found 1 eligible text channels to process",
    );
    expect(counted.messages.fetch).toHaveBeenCalledTimes(1);
    for (const { messages } of leftOut) {
      expect(messages.fetch).not.toHaveBeenCalled();
    }
  });

  it("are read ten at a time", async () => {
    const channels = Array.from({ length: 12 }, (_, i) =>
      channel(`channel-${i}`, []),
    );
    const lines = await report(channels);
    expect(lines).toContain(
      "[BATCH 1/2] Processing 10 channels concurrently...",
    );
    expect(lines).toContain(
      "[BATCH 2/2] Processing 2 channels concurrently...",
    );
    expect(lines).toContain(
      "\n[CH 12/12] Processing: #channel-11 (Category: Chat)",
    );
  });
});

describe("the history of a channel", () => {
  it("is read page by page until one is not full", async () => {
    const messages = Array.from({ length: 130 }, (_, i) =>
      said("alice", i / 10),
    );
    const general = channel("general", messages);
    const lines = await report([general]);
    expect(
      general.messages.fetch.mock.calls.map(([options]) => options),
    ).toEqual([
      { limit: 100, cache: true },
      { limit: 100, cache: true, before: messages[99].id },
      // A batch that came up short is asked to be filled first.
      { limit: 70, cache: true, before: messages[129].id },
    ]);
    const logged = "  [CH 1/1] [FETCH]";
    expect(lines).toContain(`${logged} Batch 1: 100 messages (100 new)`);
    expect(lines).toContain(`${logged} Total unique messages collected: 100`);
    expect(lines).toContain(`${logged} Batch 2: 30 messages (30 new)`);
    expect(lines).toContain(
      `${logged} Retrieved only 30 messages, channel history exhausted`,
    );
    expect(lines).toContain(`${logged} Total fetches for this channel: 2`);
  });

  it("is read no further than the page that crosses 36 months", async () => {
    const recent = Array.from({ length: 98 }, () => said("alice", 10));
    const old = Array.from({ length: 60 }, () => said("bob", 5 * 365));
    const general = channel("general", [...recent, ...old]);
    const lines = await report([general]);
    expect(general.messages.fetch).toHaveBeenCalledTimes(1);
    expect(lines).toContain(
      "  [CH 1/1] [PROCESS] Found 98 messages in the last 36 months (out of 100 total fetched)",
    );
    expect(lines).toContain(
      "  [CH 1/1] [USERS] Found 1 unique users in the last 36 months",
    );
  });

  it("is left when Discord answers with the same page again", async () => {
    const page = Array.from({ length: 100 }, () => said("alice", 1));
    const general = channel("general", page);
    general.messages.fetch.mockImplementation(
      async () => new Collection(page.map((message) => [message.id, message])),
    );
    const lines = await report([general]);
    expect(general.messages.fetch).toHaveBeenCalledTimes(2);
    expect(lines).toContain(
      "  [CH 1/1] [FETCH] WARNING: Got same oldest message ID as previous batch (duplicate #1)",
    );
    expect(lines).toContain(
      "  [CH 1/1] [FETCH] All messages in this batch are duplicates, stopping",
    );
    expect(lines).toContain("[SUMMARY] Total messages (36 months): 100");
  });

  it("is left when Discord answers with the same short page again", async () => {
    const page = Array.from({ length: 30 }, () => said("alice", 1));
    const general = channel("general", page);
    general.messages.fetch.mockImplementation(async () => {
      // Asked without end, the report would never let the test finish.
      if (general.messages.fetch.mock.calls.length > 5) {
        throw new Error("asked for the same page over and over");
      }
      return new Collection(page.map((message) => [message.id, message]));
    });
    const lines = await report([general]);
    expect(general.messages.fetch).toHaveBeenCalledTimes(2);
    expect(lines).toContain("[SUMMARY] Total messages (36 months): 30");
  });
});

describe("the report", () => {
  it("ranks channels by messages a day, and members over all channels", async () => {
    const lines = await report([
      channel("quiet", []),
      channel("slow", [said("bob", 1), said("alice", 5)]),
      channel("busy", [said("bob", 2), said("bob", 3), said("carol", 4)]),
    ]);
    expect(rowsUnder(lines, "Rank | Avg/Day")).toEqual([
      "   1 |    1.50 |        3 |     2 |        2 | Chat                 | busy                 | 1. bob (2), 2. carol (1)",
      "   2 |    0.50 |        2 |     2 |        1 | Chat                 | slow                 | 1. bob (1), 2. alice (1)",
      "   3 |    0.00 |        0 |     0 |      N/A | Chat                 | quiet                | No activity",
    ]);
    expect(rowsUnder(lines, "Rank | Username")).toEqual([
      "   1 | bob                     |              3 |               2",
      "   2 | alice                   |              1 |               1",
      "   3 | carol                   |              1 |               1",
    ]);
    for (const line of [
      "[SUMMARY] Total messages (36 months): 5",
      "[SUMMARY] Active channels: 2",
      "[SUMMARY] Inactive channels: 1",
      "[SUMMARY] Most active channel (by avg/day): busy (1.50 messages/day)",
      "[SUMMARY] Total channels processed: 3",
      "[SUMMARY] Total API fetches made: 3",
      "[SUMMARY] Average fetches per channel: 1.00",
      "[SUMMARY] Total unique users across all channels: 3",
    ]) {
      expect(lines).toContain(line);
    }
  });

  it("goes on without a channel that cannot be read", async () => {
    const broken = channel("broken", []);
    broken.messages.fetch.mockRejectedValue(new Error("Missing Access"));
    const lines = await report([broken, channel("fine", [said("bob", 1)])]);
    expect(console.error).toHaveBeenCalledWith(
      "  [CH 1/2] [ERROR] Failed to fetch messages for channel broken:",
      "Missing Access",
    );
    expect(rowsUnder(lines, "Rank | Avg/Day")).toHaveLength(1);
    expect(lines).toContain("[SUMMARY] Total channels processed: 2");
    expect(lines).toContain("[SUMMARY] Total API fetches made: 2");
  });

  it("ends at once when the server is not there", async () => {
    const client = { guilds: { cache: new Map() } };
    await ChannelAnalytics.displayAllChannelActivity(client as never);
    expect(console.error).toHaveBeenCalledWith(
      "[ERROR] Primary guild not found",
    );
    expect(printed().join("\n")).not.toContain("Summary");
  });
});
