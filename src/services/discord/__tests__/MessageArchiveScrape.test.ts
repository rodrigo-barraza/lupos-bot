// What a scrape of a server chooses to read, how far back it goes, and
// which archived messages it takes for deleted; and the two upkeep runs
// over what is archived already.

import { ChannelType, Collection } from "discord.js";
import { DISCORD_USERS } from "@rodrigo-barraza/utilities-library/taxonomy";
import { fakeArchive } from "#root/services/__tests__/support/fakeArchive.ts";

const media = vi.hoisted(() => ({
  available: true,
  copy: vi.fn(async (): Promise<Record<string, unknown>> => ({})),
}));

vi.mock("#root/wrappers/DiscordWrapper.ts", () => ({
  isMessageContentWithheld: () => false,
}));
vi.mock("#root/services/MediaArchivalService.ts", () => ({
  default: {
    isAvailable: () => media.available,
    archiveMessageMedia: media.copy,
    rewriteDocumentUrls: vi.fn(),
  },
}));
vi.mock("#root/services/discord/transformers.ts", () => ({
  transformMessageRoot: ({ id, content }: { id: string; content: string }) => ({
    id,
    content,
    attachments: ["fresh"],
  }),
  transformReaction: (reaction: unknown) => reaction,
}));

const { default: MessageArchive } = await import("../MessageArchive.ts");

const OWNER = DISCORD_USERS.owner;

beforeEach(() => {
  media.available = true;
  media.copy.mockReset().mockResolvedValue({});
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
});

afterEach(() => vi.restoreAllMocks());

const at = (seconds: number) => new Date(seconds * 1000);

const message = (seconds: number, authorId = "1") => ({
  id: String(seconds),
  content: `message ${seconds}`,
  author: { id: authorId },
  createdAt: at(seconds),
  createdTimestamp: seconds * 1000,
});

type FakeMessage = ReturnType<typeof message>;

/** A voice channel of `category` with these messages, newest first. */
function channelOf(id: string, category: string, history: FakeMessage[]) {
  const fetch = vi.fn(async (options: { limit: number; before?: string }) => {
    const page = history
      .filter((entry) => !options.before || entry.id < options.before)
      .slice(0, options.limit);
    return new Collection(page.map((entry) => [entry.id, entry]));
  });
  return {
    id,
    name: id,
    parentId: category,
    type: ChannelType.GuildVoice,
    client: { user: { id: "bot" } },
    isTextBased: () => true,
    isVoiceBased: () => true,
    isThread: () => false,
    permissionsFor: () => ({ has: () => true }),
    messages: { fetch },
  };
}

function serverWith(...channels: ReturnType<typeof channelOf>[]) {
  const guild = {
    name: "guild",
    channels: {
      cache: new Collection(channels.map((entry) => [entry.id, entry])),
      fetchActiveThreads: async () => ({ threads: new Map() }),
    },
  };
  const client = {
    guilds: { cache: new Map([["guild", guild]]) },
    channels: guild.channels,
  };
  const archive = fakeArchive();
  const scrape = (options: object = {}) =>
    MessageArchive.fetchAndSaveAllServerMessages(
      client as never,
      archive.mongo,
      "guild",
      { batchSize: 2, dateLimit: null as never, ...options },
    );
  const savedIds = () =>
    archive
      .docs("Messages")
      .map(({ id }) => id)
      .sort();
  return { archive, client: client as never, scrape, savedIds };
}

describe("the channels a scrape reads", () => {
  const three = () => [
    channelOf("one", "chat", [message(1)]),
    channelOf("two", "chat", [message(2)]),
    channelOf("three", "games", [message(3)]),
  ];

  it("are all of them, and those read whole are passed over next time", async () => {
    const channels = three();
    const { archive, scrape, savedIds } = serverWith(...channels);
    expect(await scrape()).toMatchObject({
      guildId: "guild",
      guildName: "guild",
      channelsProcessed: 3,
      totalMessagesSaved: 3,
      totalDuplicates: 0,
      totalErrors: 0,
      foundChannelIds: [],
    });
    expect(savedIds()).toEqual(["1", "2", "3"]);
    expect(
      archive
        .docs("MessageScrapeCheckpoints")
        .map(({ completed }) => completed),
    ).toEqual([true, true, true]);
    expect(await scrape()).toMatchObject({ channelsProcessed: 0 });
    expect(await scrape({ autoResume: false })).toMatchObject({
      channelsProcessed: 3,
      totalMessagesSaved: 0,
      totalDuplicates: 3,
    });
  });

  it("are the ones asked for by id, before any category", async () => {
    const { scrape, savedIds } = serverWith(...three());
    const asked = { channelIds: ["two", "gone"], categoryIds: ["games"] };
    expect(await scrape(asked)).toMatchObject({ foundChannelIds: ["two"] });
    expect(savedIds()).toEqual(["2"]);
  });

  it("are those of the categories asked for", async () => {
    const { scrape, savedIds } = serverWith(...three());
    await scrape({ categoryIds: ["chat"] });
    expect(savedIds()).toEqual(["1", "2"]);
  });

  it("are the ones with a resume point, each read on from there", async () => {
    const [one, two, three_] = three();
    const long = channelOf("long", "chat", [
      message(9),
      message(8),
      message(7),
    ]);
    const { scrape, savedIds } = serverWith(one, two, three_, long);
    await scrape({
      resumePoints: [
        { channelId: "long", lastMessageId: "9" },
        { channelId: "one", lastMessageId: "" },
      ],
    });
    expect(savedIds()).toEqual(["7", "8"]);
  });

  it("are read on from the checkpoint of a run that was cut short", async () => {
    const long = channelOf("long", "chat", [
      message(9),
      message(8),
      message(7),
    ]);
    const { archive, scrape, savedIds } = serverWith(long);
    archive.docs("MessageScrapeCheckpoints").push({
      guildId: "guild",
      channelId: "long",
      version: 2,
      completed: false,
      lastMessageId: "8",
    });
    await scrape();
    expect(savedIds()).toEqual(["7"]);
  });

  it("are read no more than concurrencyLimit at a time", async () => {
    const channels = three();
    let reading = 0;
    let most = 0;
    for (const { messages } of channels) {
      messages.fetch.mockImplementation(async () => {
        most = Math.max(most, ++reading);
        await new Promise((resolve) => setTimeout(resolve, 1));
        reading--;
        return new Collection<string, FakeMessage>();
      });
    }
    const { scrape } = serverWith(...channels);
    const result = await scrape({ concurrencyLimit: 2 });
    expect(result).toMatchObject({ channelsProcessed: 3 });
    expect(most).toBe(2);
  });

  it("are none when the server is not there", async () => {
    const { archive } = serverWith();
    const nowhere = { guilds: { cache: new Map() } };
    expect(
      await MessageArchive.fetchAndSaveAllServerMessages(
        nowhere as never,
        archive.mongo,
        "guild",
      ),
    ).toBeUndefined();
  });
});

describe("a date limit", () => {
  const DAY = 24 * 60 * 60;
  const start = Date.parse("2026-01-10") / 1000;

  it("ends the read at the page that crosses it, written only down to it", async () => {
    const history = [start + DAY, start + 5, start - 5, start - 9, start - DAY];
    const channel = channelOf(
      "general",
      "chat",
      history.map((seconds) => message(seconds)),
    );
    const { scrape, savedIds } = serverWith(channel);
    await scrape({ dateLimit: "2026-01-10", batchSize: 3 });
    expect(channel.messages.fetch).toHaveBeenCalledTimes(1);
    expect(savedIds()).toEqual([String(start + 5), String(start + DAY)]);
  });
});

describe("an archived message Discord no longer has", () => {
  // Ids of its own for each test: a deletion is remembered by id.
  const archived = (seconds: number, authorId = OWNER) => ({
    id: String(seconds),
    channelId: "general",
    author: { id: authorId },
    createdTimestamp: seconds * 1000,
  });
  const deletedIds = (archive: ReturnType<typeof fakeArchive>) =>
    archive
      .docs("Messages")
      .filter(({ isDeleted }) => isDeleted)
      .map(({ id }) => id);

  it("is marked when it is a tracked member's, between what was read", async () => {
    const { archive, scrape } = serverWith(
      channelOf("general", "chat", [message(8, OWNER), message(4), message(2)]),
    );
    archive
      .docs("Messages")
      .push(archived(9), archived(6), archived(5, "1"), archived(1));
    await scrape();
    // 9 is newer than the scan; 5 is not a tracked member's.
    expect(deletedIds(archive)).toEqual(["6", "1"]);
  });

  it("is left alone below the page where the read broke off", async () => {
    const channel = channelOf("general", "chat", [message(28), message(26)]);
    const { archive, scrape } = serverWith(channel);
    archive.docs("Messages").push(archived(27), archived(21));
    channel.messages.fetch
      .mockImplementationOnce(channel.messages.fetch.getMockImplementation()!)
      .mockRejectedValueOnce(new Error("Service Unavailable"));
    await scrape();
    expect(deletedIds(archive)).toEqual(["27"]);
  });

  it("is left alone before the date limit, and where nothing was read", async () => {
    const general = channelOf("general", "chat", [message(38, OWNER)]);
    const { archive, scrape } = serverWith(general);
    archive.docs("Messages").push(archived(37), archived(33));
    await scrape({ dateLimit: at(35).toISOString() });
    expect(deletedIds(archive)).toEqual(["37"]);

    general.messages.fetch.mockResolvedValue(new Collection());
    await scrape({ autoResume: false });
    expect(deletedIds(archive)).toEqual(["37"]);
    expect(console.log).toHaveBeenCalledWith(
      "  [CLEANUP] #general: Skipped — no scanned window to compare against",
    );
  });
});

describe("a checkpoint that cannot be written", () => {
  const checkpointsOf = ({ mongo }: ReturnType<typeof fakeArchive>) =>
    mongo.db("lupos").collection("MessageScrapeCheckpoints");
  const refuse = async () => {
    throw new Error("simulated Mongo failure");
  };
  const history = () => [5, 4, 3, 2, 1].map((seconds) => message(seconds));

  it("loses none of the pages read, and is counted once", async () => {
    const { archive, scrape, savedIds } = serverWith(
      channelOf("one", "chat", history()),
    );
    vi.mocked(checkpointsOf(archive).updateOne).mockImplementationOnce(refuse);
    expect(await scrape()).toMatchObject({
      channelsProcessed: 1,
      totalMessagesSaved: 4,
      totalErrors: 1,
      retryableErrors: 1,
    });
    expect(savedIds()).toEqual(["2", "3", "4", "5"]);
    expect(archive.docs("MessageScrapeCheckpoints")).toEqual([]);
  });

  it("does not end the scrape of the other channels", async () => {
    const { archive, scrape, savedIds } = serverWith(
      channelOf("one", "chat", []),
      channelOf("two", "chat", history()),
    );
    vi.mocked(checkpointsOf(archive).updateOne).mockImplementationOnce(refuse);
    expect(await scrape({ concurrencyLimit: 1 })).toMatchObject({
      channelsProcessed: 2,
      totalMessagesSaved: 5,
      totalErrors: 1,
    });
    expect(savedIds()).toEqual(["1", "2", "3", "4", "5"]);
  });
});

describe("purgeDeletedMessagesForUsers", () => {
  const stored = (id: string, channelId: string, authorId = OWNER) => ({
    id,
    channelId,
    guildId: "guild",
    author: { id: authorId },
  });
  const answers = (outcomes: Record<string, number | null>) =>
    vi.fn(async (id: string) => {
      if (outcomes[id] === null) return { id };
      throw Object.assign(new Error("refused"), { code: outcomes[id] });
    });

  it("marks only what Discord says is gone, and counts the rest", async () => {
    const general = channelOf("general", "chat", []);
    general.messages.fetch = answers({
      there: null,
      gone: 10008,
      hidden: 50001,
    }) as never;
    const { archive, client } = serverWith(general);
    archive
      .docs("Messages")
      .push(
        stored("there", "general"),
        stored("gone", "general"),
        stored("hidden", "general"),
        stored("elsewhere", "removed-channel"),
        stored("other", "general", "1"),
      );
    const purge = (users: string[], options?: object) =>
      MessageArchive.purgeDeletedMessagesForUsers(
        client,
        archive.mongo,
        "guild",
        users,
        options,
      );
    expect(await purge([OWNER], { concurrencyLimit: 2 })).toEqual({
      verified: 1,
      deleted: 1,
      errors: 2,
    });
    expect(
      archive.docs("Messages").filter(({ isDeleted }) => isDeleted),
    ).toMatchObject([{ id: "gone" }]);
    expect(await purge(["nobody"])).toEqual({
      verified: 0,
      deleted: 0,
      errors: 0,
    });
  });
});

describe("backfillMediaArchive", () => {
  function backfillOf(...docs: { id: string; channelId: string }[]) {
    const general = channelOf("general", "chat", []);
    const fetch = vi.fn(async (id: string) => ({ id, content: "" }));
    general.messages.fetch = fetch as never;
    const { archive, client } = serverWith(general);
    archive
      .docs("Messages")
      .push(...docs.map((doc) => ({ _id: `_${doc.id}`, ...doc })));
    // The stored messages are found by their media, which the fake cannot do.
    const { find, countDocuments } = archive.collection("Messages");
    const found = { toArray: async () => [...archive.docs("Messages")] };
    find.mockReturnValue({ batchSize: () => found } as never);
    countDocuments.mockResolvedValue(docs.length);
    const run = (options: object = {}) =>
      MessageArchive.backfillMediaArchive(client, archive.mongo, options);
    return { archive, run, fetch, countDocuments };
  }

  it("links the copies, and settles every message it could not copy", async () => {
    const { archive, run, fetch } = backfillOf(
      { id: "copied", channelId: "general" },
      { id: "bare", channelId: "general" },
      { id: "gone", channelId: "general" },
      { id: "broken", channelId: "general" },
      { id: "elsewhere", channelId: "removed-channel" },
    );
    fetch.mockImplementation(async (id: string) => {
      if (id === "gone")
        throw Object.assign(new Error("gone"), { code: 10008 });
      if (id === "broken") throw new Error("Service Unavailable");
      return { id, content: "" };
    });
    media.copy.mockResolvedValueOnce({ url: { publicUrl: "copy" } });
    expect(await run({ guildId: "guild" })).toEqual({
      processed: 5,
      archived: 1,
      errors: 1,
    });
    const [copied, ...rest] = archive.docs("Messages");
    expect(copied).toMatchObject({
      mediaArchive: { url: { publicUrl: "copy" } },
      attachments: ["fresh"],
    });
    expect(rest.map(({ mediaArchive }) => mediaArchive)).toEqual([
      {},
      {},
      {},
      {},
    ]);
  });

  it("asks for the messages its options name", async () => {
    const { run, countDocuments } = backfillOf();
    const nothing = { processed: 0, archived: 0, errors: 0 };
    expect(
      await run({
        authorIds: ["1"],
        guildId: "guild",
        channelId: "general",
        forceRetry: true,
      }),
    ).toEqual(nothing);
    expect(countDocuments.mock.calls[0][0]).toMatchObject({
      "author.id": { $in: ["1"] },
      guildId: "guild",
      channelId: "general",
      $and: [
        {
          $or: [
            { mediaArchive: { $exists: false } },
            { mediaArchive: { $eq: {} } },
          ],
        },
        {},
      ],
    });
    media.available = false;
    countDocuments.mockClear();
    expect(await run()).toEqual(nothing);
    expect(countDocuments).not.toHaveBeenCalled();
  });
});
