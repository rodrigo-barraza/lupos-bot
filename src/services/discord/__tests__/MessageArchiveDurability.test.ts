// Nothing said is lost between Discord and the archive: a backfill that
// lost a page is not over, and live saves, edits and deletions of one
// message cannot overtake each other.

import { ChannelType, Collection, PermissionFlagsBits } from "discord.js";
import {
  MongoBulkWriteError,
  MongoNetworkError,
  MongoServerError,
} from "mongodb";
import { DISCORD_USERS } from "@rodrigo-barraza/utilities-library/taxonomy";
import { fakeArchive } from "#root/services/__tests__/support/fakeArchive.ts";

const media = vi.hoisted(() => ({
  copy: vi.fn(async (): Promise<Record<string, unknown>> => ({})),
}));

/** The one message that cannot be made into a document. */
const unreadable = vi.hoisted(() => ({ id: "" }));

vi.mock("#root/wrappers/DiscordWrapper.ts", () => ({
  isMessageContentWithheld: () => false,
}));
vi.mock("#root/services/MediaArchivalService.ts", () => ({
  default: {
    isAvailable: () => true,
    archiveMessageMedia: media.copy,
    rewriteDocumentUrls: vi.fn(),
  },
}));
vi.mock("#root/services/discord/transformers.ts", () => ({
  transformMessageRoot: ({
    id,
    content,
    embeds = [],
  }: {
    id: string;
    content: string;
    embeds?: unknown[];
  }) => {
    if (id === unreadable.id) throw new Error("no author");
    return { id, content, embeds };
  },
  transformReaction: (reaction: unknown) => reaction,
}));

const { default: MessageArchive } = await import("../MessageArchive.ts");
const {
  keptWriteCount,
  markMessagesDeleted,
  retryKeptWrites,
  settleArchiveWrites,
} = await import("../ArchiveWrites.ts");

const PAGE = 2;

beforeEach(() => {
  media.copy.mockReset().mockResolvedValue({});
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
});

afterEach(() => vi.restoreAllMocks());

/** The next media copy waits until the returned function is called. */
function holdNextCopy(): () => void {
  let finish = () => {};
  media.copy.mockReturnValueOnce(
    new Promise((resolve) => (finish = () => resolve({}))),
  );
  return () => finish();
}

describe("a backfill", () => {
  const message = (id: number) => ({
    id: String(id),
    content: `message ${id}`,
    author: { id: "1" },
    createdAt: new Date(id * 1000),
    createdTimestamp: id * 1000,
  });

  /** Two pages, newest first. */
  function backfill({ closed = false } = {}) {
    const history = closed ? [] : [message(4), message(3), message(2)];
    const fetch = vi.fn(async (options: { limit: number; before?: string }) => {
      // Without the permission Discord answers with an empty history.
      const page = history
        .filter(({ id }) => !options.before || id < options.before)
        .slice(0, options.limit);
      return new Collection(page.map((entry) => [entry.id, entry]));
    });
    const channel = {
      id: "general",
      name: "general",
      type: ChannelType.GuildVoice,
      client: { user: { id: "bot" } },
      isTextBased: () => true,
      isVoiceBased: () => true,
      isThread: () => false,
      permissionsFor: () => ({
        has: (needed: bigint[]) =>
          !closed || !needed.includes(PermissionFlagsBits.ReadMessageHistory),
      }),
      messages: { fetch },
    };
    const guild = {
      name: "guild",
      channels: {
        cache: new Collection([["general", channel]]),
        fetchActiveThreads: async () => ({ threads: new Map() }),
      },
    };
    const client = { guilds: { cache: new Map([["guild", guild]]) } };
    const archive = fakeArchive();
    const run = (options: object = {}) =>
      MessageArchive.fetchAndSaveAllServerMessages(
        client as never,
        archive.mongo,
        "guild",
        { batchSize: PAGE, dateLimit: null as never, ...options },
      );
    const checkpoint = () => archive.docs("MessageScrapeCheckpoints")[0];
    const savedIds = () => archive.docs("Messages").map(({ id }) => id);
    return { archive, run, checkpoint, savedIds, fetch, guild };
  }

  /** What the driver throws when some writes of a batch were refused. */
  const refusal = (...writeErrors: { code: number; index: number }[]) =>
    new MongoBulkWriteError(
      {
        message: "write errors",
        code: writeErrors[0].code,
        writeErrors,
      } as never,
      { upsertedCount: 1 } as never,
    );

  it("marks a channel read whole as completed", async () => {
    const { run, checkpoint, savedIds } = backfill();
    await run();
    expect(savedIds()).toEqual(["4", "3", "2"]);
    expect(checkpoint()).toMatchObject({ completed: true, lastMessageId: "2" });
  });

  it("does not call a channel completed when a page could not be read", async () => {
    const { run, checkpoint, fetch } = backfill();
    fetch
      .mockImplementationOnce(fetch.getMockImplementation() as never)
      .mockRejectedValueOnce(new Error("Service Unavailable"));
    const result = await run();
    expect(result).toMatchObject({ totalErrors: 1, retryableErrors: 1 });
    expect(checkpoint()?.completed).not.toBe(true);
  });

  it("reads a channel asked for by id although Discord lists no threads", async () => {
    const { run, guild, savedIds } = backfill();
    guild.channels.fetchActiveThreads = async () => {
      throw new Error("Service Unavailable");
    };
    expect(await run()).toMatchObject({ totalErrors: 1 });
    const asked = { channelIds: ["general"], forceUpdate: true };
    expect(await run(asked)).toMatchObject({ totalErrors: 0 });
    // One that is not there may be a thread on the list that did not come.
    const thread = { channelIds: ["general", "thread"], forceUpdate: true };
    expect(await run(thread)).toMatchObject({ totalErrors: 1 });
    expect(savedIds()).toEqual(["4", "3", "2"]);
  });

  it("moves no checkpoint past a page the database did not take", async () => {
    const { archive, run, checkpoint, savedIds } = backfill();
    // The driver wraps a lost connection in a bulk error with no refusals.
    archive.collection("Messages").bulkWrite.mockRejectedValueOnce(
      new MongoBulkWriteError(new MongoNetworkError("connection closed"), {
        upsertedCount: 0,
      } as never),
    );
    const result = await run();
    // The page after the lost one is saved; the next run still reads both.
    expect(savedIds()).toEqual(["2"]);
    expect(checkpoint()).toBeUndefined();
    expect(result).toMatchObject({ totalErrors: 2, retryableErrors: 2 });
  });

  it("goes on past a message it cannot archive, without calling the channel completed", async () => {
    const { run, checkpoint, savedIds } = backfill();
    unreadable.id = "3";
    const result = await run();
    unreadable.id = "";
    expect(savedIds()).toEqual(["4", "2"]);
    expect(checkpoint()).toBeUndefined();
    // Another try would fail in the same way: the catch-up need not wait.
    expect(result).toMatchObject({ totalErrors: 1, retryableErrors: 0 });
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Message 3 cannot be archived"),
    );
  });

  it("tells a refusal that is final from one another try can mend", async () => {
    const { archive, run } = backfill();
    archive
      .collection("Messages")
      .bulkWrite.mockRejectedValueOnce(refusal({ code: 11000, index: 0 }))
      .mockRejectedValueOnce(refusal({ code: 17419, index: 0 }));
    const result = await run();
    expect(result).toMatchObject({ totalErrors: 2, retryableErrors: 1 });
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Message 2 refused by Mongo with code 17419"),
    );
  });

  it("does not take a channel closed to the bot for an empty one", async () => {
    const { run, checkpoint, fetch } = backfill({ closed: true });
    const result = await run();
    await run();
    expect(fetch).not.toHaveBeenCalled();
    expect(checkpoint()).toBeUndefined();
    expect(result).toMatchObject({
      closedChannelIds: ["general"],
      retryableErrors: 0,
    });
    const named = vi
      .mocked(console.warn)
      .mock.calls.filter(([line]) => String(line).includes("is closed to"));
    expect(named).toHaveLength(1);
  });

  it("names a channel whose history is refused as closed", async () => {
    const { run, fetch } = backfill();
    fetch.mockRejectedValueOnce(
      Object.assign(new Error("Missing Access"), { status: 403 }),
    );
    expect(await run()).toMatchObject({
      closedChannelIds: ["general"],
      totalErrors: 1,
      retryableErrors: 0,
    });
  });

  it("reads again what a checkpoint of the earlier scraper called completed", async () => {
    const { archive, run, checkpoint, savedIds, fetch } = backfill();
    archive.docs("MessageScrapeCheckpoints").push({
      guildId: "guild",
      channelId: "general",
      completed: true,
      lastMessageId: "3",
    });
    fetch
      .mockImplementationOnce(fetch.getMockImplementation() as never)
      .mockImplementationOnce(async () => {
        await vi.waitFor(() => expect(checkpoint().version).toBeDefined());
        throw new Error("Service Unavailable");
      });
    await run();
    expect(fetch.mock.calls[0][0]).not.toHaveProperty("before");
    expect(savedIds()).toEqual(["4", "3"]);
    // The old word is taken back, not renewed.
    expect(checkpoint().completed).toBe(false);
  });

  it("gives way to an edit and a reaction written while it copied media", async () => {
    const { archive, run } = backfill();
    const finishCopy = holdNextCopy();
    const running = run();
    await vi.waitFor(() => expect(media.copy).toHaveBeenCalledTimes(1));
    await MessageArchive.updateMessageInMongo(
      { id: "4", content: "edited" } as never,
      archive.mongo,
    );
    await MessageArchive.syncReactionsToMongo(
      {
        id: "3",
        reactions: { cache: new Collection([["x", "new"]]) },
      } as never,
      archive.mongo,
    );
    finishCopy();
    await running;
    expect(archive.docs("Messages")).toMatchObject([
      { id: "4", content: "edited" },
      { id: "3", content: "message 3", reactions: ["new"] },
      { id: "2" },
    ]);
  });

  it("marks what was deleted meanwhile also when a page is partly refused", async () => {
    const { archive, run } = backfill();
    const { bulkWrite } = archive.collection("Messages");
    const write = bulkWrite.getMockImplementation() as typeof bulkWrite;
    bulkWrite.mockImplementationOnce(async (operations) => {
      await write(operations.slice(0, 1));
      throw refusal({ code: 17419, index: 1 });
    });
    const finishCopy = holdNextCopy();
    const running = run();
    await vi.waitFor(() => expect(media.copy).toHaveBeenCalledTimes(1));
    await markMessagesDeleted(archive.mongo, ["4"]);
    finishCopy();
    await running;
    expect(archive.docs("Messages")[0]).toMatchObject({
      id: "4",
      isDeleted: true,
    });
  });

  it("is not over while a message deleted meanwhile could not be marked", async () => {
    const { archive, run, checkpoint } = backfill();
    const finishCopy = holdNextCopy();
    const running = run();
    await vi.waitFor(() => expect(media.copy).toHaveBeenCalledTimes(1));
    await markMessagesDeleted(archive.mongo, ["4"]);
    const { updateMany } = archive.collection("Messages");
    updateMany.mockRejectedValueOnce(
      new MongoServerError({ message: "refused" }),
    );
    finishCopy();
    expect(await running).toMatchObject({ totalErrors: 1, retryableErrors: 1 });
    expect(checkpoint()).toBeUndefined();
    expect(archive.docs("Messages")[0]).not.toHaveProperty("isDeleted");
    // The deletion itself waits for the next try.
    expect(keptWriteCount()).toBe(1);
    await retryKeptWrites();
    expect(archive.docs("Messages")[0]).toHaveProperty("isDeleted", true);
  });

  it("is not over while what Discord no longer has could not be marked", async () => {
    const { archive, run, checkpoint } = backfill();
    archive.docs("Messages").push({
      id: "orphan",
      channelId: "general",
      author: { id: DISCORD_USERS.owner },
      createdTimestamp: 3000,
    });
    const { updateMany } = archive.collection("Messages");
    const mark = updateMany.getMockImplementation() as typeof updateMany;
    updateMany.mockImplementation(async (filter, update) => {
      const { $in: ids } = filter.id as { $in: string[] };
      if (ids.includes("orphan")) {
        throw new MongoServerError({ message: "refused" });
      }
      return mark(filter, update);
    });
    expect(await run()).toMatchObject({ totalErrors: 1, retryableErrors: 1 });
    expect(checkpoint()).toMatchObject({ completed: false });
    expect(archive.docs("Messages")[0]).not.toHaveProperty("isDeleted");
    updateMany.mockImplementation(mark);
    await retryKeptWrites();
    expect(archive.docs("Messages")[0]).toHaveProperty("isDeleted", true);
  });
});

describe("a media backfill", () => {
  it("lets an edit stand that arrives while it copies", async () => {
    const archive = fakeArchive();
    archive.docs("Messages").push({
      _id: "a",
      id: "old-1",
      channelId: "general",
      embeds: ["before"],
    });
    // The stored message is found by its embeds, which the fake cannot do.
    const { find, countDocuments } = archive.collection("Messages");
    const stored = { toArray: async () => [...archive.docs("Messages")] };
    find.mockReturnValue({ batchSize: () => stored } as never);
    countDocuments.mockResolvedValue(1);
    const fetched = { id: "old-1", content: "", embeds: ["before"] };
    const channel = { messages: { fetch: async () => fetched } };
    const client = { channels: { cache: new Map([["general", channel]]) } };

    let finishCopy = (_copies: object) => {};
    media.copy.mockReturnValueOnce(
      new Promise((resolve) => (finishCopy = resolve as never)),
    );
    const running = MessageArchive.backfillMediaArchive(
      client as never,
      archive.mongo,
      {},
    );
    await vi.waitFor(() => expect(media.copy).toHaveBeenCalledTimes(1));
    const edited = MessageArchive.updateMessageInMongo(
      { id: "old-1", content: "", embeds: ["after"] } as never,
      archive.mongo,
    );
    // Unordered, the edit would be written before the copies.
    await new Promise((resolve) => setTimeout(resolve, 5));
    finishCopy({ url: { publicUrl: "copy" } });
    expect(await running).toMatchObject({ archived: 1, errors: 0 });
    await edited;
    expect(archive.docs("Messages")[0].embeds).toEqual(["after"]);
  });
});

describe("a live message", () => {
  const live = (content: string) => ({ id: "live-1", content }) as never;

  it("keeps an edit that arrives while its save still copies media", async () => {
    const archive = fakeArchive();
    const finishCopy = holdNextCopy();
    const saved = MessageArchive.saveMessageToMongo(
      live("first"),
      archive.mongo,
    );
    const edited = MessageArchive.updateMessageInMongo(
      live("edited"),
      archive.mongo,
    );
    // The edit has nothing to copy: unordered, it would be written first.
    await new Promise((resolve) => setTimeout(resolve, 5));
    finishCopy();
    await Promise.all([saved, edited]);
    expect(archive.docs("Messages")).toMatchObject([{ content: "edited" }]);
  });

  it("is archived as deleted when it is deleted while media is copied", async () => {
    const archive = fakeArchive();
    const finishCopy = holdNextCopy();
    const deletedWhileCopied = { id: "live-2", content: "gone" } as never;
    const saved = MessageArchive.saveMessageToMongo(
      deletedWhileCopied,
      archive.mongo,
    );
    expect(await markMessagesDeleted(archive.mongo, ["live-2"])).toBe(0);
    finishCopy();
    await saved;
    expect(archive.docs("Messages")).toMatchObject([
      { content: "gone", isDeleted: true },
    ]);
  });

  it("is waited for by a shutdown while its edit is still being fetched", async () => {
    const archive = fakeArchive();
    let finishFetch = () => {};
    const whole = { id: "live-3", content: "edited" };
    const partial = {
      id: "live-3",
      partial: true,
      fetch: () =>
        new Promise((resolve) => (finishFetch = () => resolve(whole))),
    };
    void MessageArchive.updateMessageInMongo(partial as never, archive.mongo);
    const settling = settleArchiveWrites();
    finishFetch();
    await settling;
    expect(archive.docs("Messages")).toMatchObject([{ content: "edited" }]);
  });

  it("is archived after a stall of the database", async () => {
    const archive = fakeArchive();
    archive.state.down = true;
    await MessageArchive.saveMessageToMongo(live("said"), archive.mongo);
    expect(keptWriteCount()).toBe(1);
    archive.state.down = false;
    await retryKeptWrites();
    expect(archive.docs("Messages")).toMatchObject([{ content: "said" }]);
  });
});
