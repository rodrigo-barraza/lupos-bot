// The catch-up with the scraper and the writes it really uses, over a
// Discord that holds the history: whatever was said while the bot could not
// read it is in the archive once it can.

import {
  ChannelType,
  Collection,
  PermissionFlagsBits,
  SnowflakeUtil,
} from "discord.js";
import { fakeArchive } from "#root/services/__tests__/support/fakeArchive.ts";

vi.mock("#root/wrappers/DiscordWrapper.ts", () => ({
  default: { getGatewayDownSinceMs: () => null },
  isMessageContentWithheld: () => false,
}));
vi.mock("#root/services/MediaArchivalService.ts", () => ({
  default: { isAvailable: () => false },
}));
vi.mock("#root/services/discord/transformers.ts", () => ({
  transformMessageRoot: ({ id, content }: { id: string; content: string }) => ({
    id,
    content,
  }),
  transformReaction: (reaction: unknown) => reaction,
}));

const { catchUp, moveMark, noteClosed, ROUND_DELAY_MS } =
  await import("../ArchiveCatchUp.ts");

const START = Date.parse("2026-06-01T12:00:00Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const idAt = (ms: number) => SnowflakeUtil.generate({ timestamp: ms });

interface Said {
  id: string;
  content: string;
  createdAt: Date;
  createdTimestamp: number;
  author: { id: string };
}

const refusal = () =>
  Object.assign(new Error("Missing Access"), { status: 403 });

/** A channel with its history, which only an open one hands out. */
function fakeChannel(name: string) {
  const said: Said[] = [];
  const state = { isOpen: true, refuses: false, lastKnownId: "" };
  const channel = {
    id: String(idAt(START - 365 * DAY)),
    name,
    type: ChannelType.GuildVoice,
    client: { user: {} },
    parentId: null,
    isDMBased: () => false,
    isTextBased: () => true,
    isThread: () => false,
    isVoiceBased: () => false,
    permissionsFor: () => ({
      has: (needed: bigint[]) =>
        !needed.includes(PermissionFlagsBits.ManageThreads) &&
        (state.isOpen || !needed.includes(PermissionFlagsBits.ViewChannel)),
    }),
    get lastMessageId() {
      return state.lastKnownId || null;
    },
    messages: {
      fetch: async ({ limit, before }: { limit: number; before?: string }) => {
        if (state.refuses) {
          throw refusal();
        }
        const page = said
          .filter(({ id }) => !before || BigInt(id) < BigInt(before))
          .reverse()
          .slice(0, limit);
        return new Collection(page.map((message) => [message.id, message]));
      },
    },
  };
  const say = (content: string, ms = Date.now()) => {
    const id = String(idAt(ms));
    const createdAt = new Date(ms);
    said.push({
      id,
      content,
      createdAt,
      createdTimestamp: ms,
      author: { id: "1" },
    });
    // Nothing is heard of a closed channel, not even that it goes on.
    if (state.isOpen) state.lastKnownId = id;
  };
  /** What Discord answers when it is asked for the channel itself. */
  const refresh = () => (state.lastKnownId = said.at(-1)?.id ?? "");
  return { channel, state, say, refresh };
}

/**
 * A channel with an archived thread, which only the public list names. The
 * bot has no Manage Threads: the whole private list is always refused.
 */
function fakeParent(type: ChannelType.GuildText | ChannelType.GuildForum) {
  const parent = fakeChannel("parent");
  const thread = fakeChannel("thread");
  const list = {
    isRefused: false,
    isPrivateRefused: false,
    isEmpty: false,
    asked: 0,
  };
  thread.channel.id = String(idAt(START - 200 * DAY));
  Object.assign(thread.channel, {
    isThread: () => true,
    parentId: parent.channel.id,
    permissionsFor: parent.channel.permissionsFor,
  });
  Object.assign(parent.channel, {
    type,
    isTextBased: () => type === ChannelType.GuildText,
    threads: {
      fetchArchived: async (options: { type: string; fetchAll: boolean }) => {
        if (options.type !== "public") {
          if (options.fetchAll || list.isPrivateRefused) throw refusal();
          return { threads: new Map(), hasMore: false };
        }
        list.asked++;
        if (list.isRefused || !parent.state.isOpen) throw refusal();
        const named = list.isEmpty ? [] : [thread.channel];
        return {
          threads: new Map(named.map((entry) => [entry.id, entry])),
          hasMore: false,
        };
      },
    },
  });
  return { parent, thread, list };
}

function fakeDiscord(...fakes: ReturnType<typeof fakeChannel>[]) {
  const channels = new Collection(
    fakes.map(({ channel }) => [channel.id, channel]),
  );
  const guild = {
    id: "guild",
    name: "guild",
    available: true,
    channels: {
      cache: channels,
      fetchActiveThreads: async () => ({
        threads: new Map<string, unknown>(),
      }),
    },
  };
  for (const { channel } of fakes) Object.assign(channel, { guild });
  return {
    guilds: { cache: new Collection([["guild", guild]]) },
    channels: {
      cache: channels,
      fetch: async (id: string) => {
        const fake = fakes.find(({ channel }) => channel.id === id);
        if (!fake || !channels.has(id)) {
          throw Object.assign(new Error("Unknown Channel"), {
            status: 404,
            code: 10003,
          });
        }
        fake.refresh();
        return fake.channel;
      },
    },
  };
}

function archiveMarkedAt(ms: number) {
  const archive = fakeArchive();
  archive.docs("BotState").push({ _id: "archiveMark", at: new Date(ms) });
  const contents = () => archive.docs("Messages").map(({ content }) => content);
  const state = () =>
    archive.docs("BotState")[0] as {
      at: Date;
      closedSince?: Record<string, Date>;
    };
  return { archive, contents, state };
}

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a channel closed to the bot", () => {
  it("is read from where it was closed once it is open again, however long that took", async () => {
    const mods = fakeChannel("mods");
    const general = fakeChannel("general");
    // Two channels are not made in the same moment.
    general.channel.id = String(idAt(START - 300 * DAY));
    const discord = fakeDiscord(mods, general) as never;
    const { archive, contents, state } = archiveMarkedAt(START - 60 * MINUTE);
    mods.say("before", START - 30 * MINUTE);
    mods.state.isOpen = false;
    general.say("heard", START - 10 * MINUTE);
    await catchUp(discord, archive.mongo);
    expect(contents()).toEqual(["heard"]);
    expect(state().at).toEqual(new Date(START));

    vi.setSystemTime(START + 3 * DAY);
    mods.say("during");
    await catchUp(discord, archive.mongo);
    expect(contents()).toEqual(["heard"]);
    // The mark goes on without it, and its own stays where it was.
    expect(state().at).toEqual(new Date(START + 3 * DAY));
    expect(Object.keys(state().closedSince ?? {})).toEqual([mods.channel.id]);
    expect(state().closedSince?.[mods.channel.id].getTime()).toBeLessThan(
      START - 30 * MINUTE,
    );

    vi.setSystemTime(START + 5 * DAY);
    mods.state.isOpen = true;
    await catchUp(discord, archive.mongo);
    expect(contents()).toEqual(["heard", "before", "during"]);
    expect(state().closedSince).toEqual({});
  });

  it("is noticed while the bot is up, closing and opening", async () => {
    const mods = fakeChannel("mods");
    const discord = fakeDiscord(mods) as never;
    const { archive, contents, state } = archiveMarkedAt(START - MINUTE);
    await moveMark(discord, archive.mongo);
    mods.state.isOpen = false;
    mods.say("just after it closed", START + 1);
    vi.setSystemTime(START + MINUTE);
    await moveMark(discord, archive.mongo);
    expect(state()).toMatchObject({
      at: new Date(START + MINUTE),
      closedSince: { [mods.channel.id]: new Date(START) },
    });

    vi.setSystemTime(START + 2 * DAY);
    await moveMark(discord, archive.mongo);
    expect(state().closedSince?.[mods.channel.id]).toEqual(new Date(START));
    mods.state.isOpen = true;
    await moveMark(discord, archive.mongo);
    expect(contents()).toEqual(["just after it closed"]);
    expect(state().closedSince).toEqual({});
  });

  it("is read also when it was closed for less than a minute", async () => {
    const mods = fakeChannel("mods");
    const discord = fakeDiscord(mods) as never;
    const { archive, contents, state } = archiveMarkedAt(START - MINUTE);
    await moveMark(discord, archive.mongo);
    mods.state.isOpen = false;
    await noteClosed(discord, archive.mongo);
    mods.say("unheard", START + 20_000);
    mods.state.isOpen = true;
    await noteClosed(discord, archive.mongo);
    vi.setSystemTime(START + MINUTE);
    await moveMark(discord, archive.mongo);
    expect(contents()).toEqual(["unheard"]);
    expect(state().closedSince).toEqual({});
  });

  it("keeps its mark also when only the read itself is refused", async () => {
    const mods = fakeChannel("mods");
    const discord = fakeDiscord(mods) as never;
    const { archive, contents, state } = archiveMarkedAt(START - MINUTE);
    mods.say("unread", START - 1);
    mods.state.refuses = true;
    await catchUp(discord, archive.mongo);
    await catchUp(discord, archive.mongo);
    expect(contents()).toEqual([]);
    expect(state().closedSince).toHaveProperty(mods.channel.id);
    mods.state.refuses = false;
    await catchUp(discord, archive.mongo);
    expect(contents()).toEqual(["unread"]);
    expect(state().closedSince).toEqual({});
  });

  it("is tried again by the periodic step alone when a refusal may have ended", async () => {
    const mods = fakeChannel("mods");
    const discord = fakeDiscord(mods);
    const { archive, contents, state } = archiveMarkedAt(START - MINUTE);
    mods.say("unread", START - 1);
    mods.state.refuses = true;
    await catchUp(discord as never, archive.mongo);
    const ask = vi
      .spyOn(discord.channels, "fetch")
      .mockRejectedValue(refusal());
    const triedAt = new Set<number>();
    for (let minute = 1; minute <= 200; minute++) {
      vi.setSystemTime(START + minute * MINUTE);
      const { length } = ask.mock.calls;
      await moveMark(discord as never, archive.mongo);
      if (ask.mock.calls.length > length) triedAt.add(minute);
    }
    expect([...triedAt]).toEqual([1, 3, 7, 15, 31, 63, 123, 183]);
    expect(state().at).toEqual(new Date(START + 200 * MINUTE));

    ask.mockRestore();
    mods.state.refuses = false;
    vi.setSystemTime(START + 243 * MINUTE);
    await moveMark(discord as never, archive.mongo);
    expect(contents()).toEqual(["unread"]);
    expect(state().closedSince).toEqual({});
  });

  it("is forgotten when it is deleted", async () => {
    const mods = fakeChannel("mods");
    const discord = fakeDiscord(mods);
    const { archive, state } = archiveMarkedAt(START - MINUTE);
    mods.state.isOpen = false;
    await moveMark(discord as never, archive.mongo);
    expect(state().closedSince).toHaveProperty(mods.channel.id);
    discord.channels.cache.delete(mods.channel.id);
    await moveMark(discord as never, archive.mongo);
    expect(state().closedSince).toEqual({});
  });
});

describe("a list of threads refused to a bot that should see it", () => {
  it("is asked for again by the periodic step, and what it names is read", async () => {
    const { parent, thread, list } = fakeParent(ChannelType.GuildText);
    const discord = fakeDiscord(parent) as never;
    const { archive, contents, state } = archiveMarkedAt(START - MINUTE);
    parent.say("in the channel", START - 2);
    thread.say("in the thread", START - 1);
    list.isRefused = true;
    await catchUp(discord, archive.mongo);
    for (let minute = 1; minute < 15; minute++) {
      vi.setSystemTime(START + minute * MINUTE);
      await moveMark(discord, archive.mongo);
    }
    expect(contents()).toEqual(["in the channel"]);
    expect(Object.keys(state().closedSince ?? {})).toEqual([
      `threads-${parent.channel.id}`,
    ]);
    // By the catch-up, then after 1, 3 and 7 minutes.
    expect(list.asked).toBe(4);

    list.isRefused = false;
    vi.setSystemTime(START + 15 * MINUTE);
    await moveMark(discord, archive.mongo);
    expect(contents()).toEqual(["in the channel", "in the thread"]);
    expect(state().closedSince).toEqual({});
  });

  it("is asked for again also when it is the server's list of active ones", async () => {
    const { parent, thread, list } = fakeParent(ChannelType.GuildForum);
    const discord = fakeDiscord(parent);
    const { channels } = discord.guilds.cache.get("guild")!;
    const { archive, contents, state } = archiveMarkedAt(START - MINUTE);
    list.isEmpty = true;
    thread.say("in the thread", START - 1);
    const listActive = vi
      .spyOn(channels, "fetchActiveThreads")
      .mockRejectedValue(refusal());
    await catchUp(discord as never, archive.mongo);
    await moveMark(discord as never, archive.mongo);
    expect(contents()).toEqual([]);
    expect(Object.keys(state().closedSince ?? {})).toEqual([
      "threads-guild-guild",
    ]);
    // Asking again does not go through the archived threads of every channel.
    expect(list.asked).toBe(1);

    listActive.mockResolvedValue({
      threads: new Map([[thread.channel.id, thread.channel]]),
    });
    vi.setSystemTime(START + 2 * MINUTE);
    await moveMark(discord as never, archive.mongo);
    expect(contents()).toEqual(["in the thread"]);
    expect(state().closedSince).toEqual({});
  });

  it("reads a thread, too, that was archived while the active ones were refused", async () => {
    const { parent, thread, list } = fakeParent(ChannelType.GuildForum);
    const discord = fakeDiscord(parent);
    const { channels } = discord.guilds.cache.get("guild")!;
    const { archive, contents, state } = archiveMarkedAt(START - MINUTE);
    list.isEmpty = true;
    thread.say("in the thread", START - 1);
    const listActive = vi
      .spyOn(channels, "fetchActiveThreads")
      .mockRejectedValue(refusal());
    await catchUp(discord as never, archive.mongo);
    vi.setSystemTime(START + 60 * MINUTE);
    await moveMark(discord as never, archive.mongo);
    expect(contents()).toEqual([]);

    Object.assign(thread.channel, { archiveTimestamp: START + 10 * MINUTE });
    list.isEmpty = false;
    listActive.mockResolvedValue({ threads: new Map() });
    vi.setSystemTime(START + 180 * MINUTE);
    await moveMark(discord as never, archive.mongo);
    expect(contents()).toEqual(["in the thread"]);
    expect(state().closedSince).toEqual({});
  });

  it("leaves a mark also when it is the joined private threads", async () => {
    const { parent, list } = fakeParent(ChannelType.GuildText);
    const discord = fakeDiscord(parent) as never;
    const { archive, state } = archiveMarkedAt(START - MINUTE);
    list.isPrivateRefused = true;
    await catchUp(discord, archive.mongo);
    expect(Object.keys(state().closedSince ?? {})).toEqual([
      `threads-${parent.channel.id}`,
    ]);
    list.isPrivateRefused = false;
    vi.setSystemTime(START + 2 * MINUTE);
    await moveMark(discord, archive.mongo);
    expect(state().closedSince).toEqual({});
  });
});

describe("a server that is down while the gateway is up", () => {
  it("leaves its mark to a forum that is still closed when it is back", async () => {
    const { parent: forum, thread } = fakeParent(ChannelType.GuildForum);
    const discord = fakeDiscord(forum);
    const guild = discord.guilds.cache.get("guild")!;
    const { archive, contents, state } = archiveMarkedAt(START - MINUTE);
    await moveMark(discord as never, archive.mongo);
    guild.available = false;
    thread.say("unheard", START + MINUTE);
    for (let minute = 1; minute <= 60; minute++) {
      vi.setSystemTime(START + minute * MINUTE);
      await moveMark(discord as never, archive.mongo);
    }
    // What the server sends when it is back says that the forum is closed.
    forum.state.isOpen = false;
    guild.available = true;
    await catchUp(discord as never, archive.mongo);
    expect(contents()).toEqual([]);
    const marks = state().closedSince ?? {};
    expect(Object.keys(marks)).toEqual([forum.channel.id]);
    expect(marks[forum.channel.id].getTime()).toBeLessThanOrEqual(START);

    vi.setSystemTime(START + 180 * MINUTE);
    await moveMark(discord as never, archive.mongo);
    forum.state.isOpen = true;
    await moveMark(discord as never, archive.mongo);
    expect(contents()).toEqual(["unheard"]);
    expect(state().closedSince).toEqual({});
  });

  it("is read on from the moment it went away", async () => {
    const general = fakeChannel("general");
    const discord = fakeDiscord(general);
    const guild = discord.guilds.cache.get("guild")!;
    const { archive, contents, state } = archiveMarkedAt(START - MINUTE);
    await moveMark(discord as never, archive.mongo);
    guild.available = false;
    general.say("unheard", START + MINUTE);
    for (let minute = 1; minute <= 90; minute++) {
      vi.setSystemTime(START + minute * MINUTE);
      await moveMark(discord as never, archive.mongo);
    }
    // A gateway session that starts over does not bring the server back.
    await catchUp(discord as never, archive.mongo);
    expect(state()).toEqual({
      _id: "archiveMark",
      at: new Date(START + 90 * MINUTE),
      closedSince: { "guild-guild": new Date(START) },
    });
    guild.available = true;
    await catchUp(discord as never, archive.mongo);
    expect(contents()).toEqual(["unheard"]);
    expect(state().closedSince).toEqual({});
  });
});

describe("an absence longer than a week", () => {
  it("is read back whole, also when the database fails on the way", async () => {
    const general = fakeChannel("general");
    const discord = fakeDiscord(general) as never;
    const { archive, contents, state } = archiveMarkedAt(START - 12 * DAY);
    const days = Array.from({ length: 12 }, (_, index) => 12 - index);
    for (const day of days) general.say(`day ${day}`, START - day * DAY + 1);
    const { bulkWrite } = archive.collection("Messages");
    const write = bulkWrite.getMockImplementation() as typeof bulkWrite;
    let pages = 0;
    bulkWrite.mockImplementation(async (operations) => {
      if (++pages === 5) throw new Error("connection closed");
      return write(operations);
    });

    const done = catchUp(discord, archive.mongo);
    await vi.advanceTimersByTimeAsync(ROUND_DELAY_MS - 1);
    expect(contents()).toHaveLength(4);
    expect(state().at.getTime()).toBeLessThan(START - 8 * DAY);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(contents()).toEqual(days.map((day) => `day ${day}`));
    expect(state().at).toEqual(new Date(START + ROUND_DELAY_MS));
  });
});
