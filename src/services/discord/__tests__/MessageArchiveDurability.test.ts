// Nothing said is lost between Discord and the archive: a backfill that
// lost a page is not over, and live saves, edits and deletions of one
// message cannot overtake each other.

import { ChannelType, Collection } from "discord.js";
import { fakeArchive } from "#root/services/__tests__/support/fakeArchive.ts";

const media = vi.hoisted(() => ({
  copy: vi.fn(async (): Promise<Record<string, unknown>> => ({})),
}));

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
  transformMessageRoot: ({ id, content }: { id: string; content: string }) => ({
    id,
    content,
  }),
  transformReaction: (reaction: unknown) => reaction,
}));

const { default: MessageArchive } = await import("../MessageArchive.ts");
const { keptWriteCount, markMessagesDeleted, retryKeptWrites } =
  await import("../ArchiveWrites.ts");

const PAGE = 2;

beforeEach(() => {
  media.copy.mockReset().mockResolvedValue({});
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
});

afterEach(() => vi.restoreAllMocks());

describe("a backfill", () => {
  const message = (id: number) => ({
    id: String(id),
    content: `message ${id}`,
    author: { id: "1" },
    createdAt: new Date(id * 1000),
    createdTimestamp: id * 1000,
  });

  /** Two pages, newest first; `failOn` breaks the fetch of one of them. */
  function backfill(failOn?: number) {
    const pages = [[message(4), message(3)], [message(2)]];
    let fetched = 0;
    const channel = {
      id: "general",
      name: "general",
      type: ChannelType.GuildVoice,
      isTextBased: () => true,
      isThread: () => false,
      messages: {
        fetch: async () => {
          const page = fetched++;
          if (page === failOn) throw new Error("Service Unavailable");
          return new Collection(pages[page].map((entry) => [entry.id, entry]));
        },
      },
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
    const run = () =>
      MessageArchive.fetchAndSaveAllServerMessages(
        client as never,
        archive.mongo,
        "guild",
        { batchSize: PAGE, dateLimit: null as never },
      );
    const checkpoint = () => archive.docs("MessageScrapeCheckpoints")[0];
    return { archive, run, checkpoint };
  }

  it("marks a channel read whole as completed", async () => {
    const { archive, run, checkpoint } = backfill();
    await run();
    expect(archive.docs("Messages")).toHaveLength(3);
    expect(checkpoint()).toMatchObject({ completed: true, lastMessageId: "2" });
  });

  it("does not call a channel completed when a page could not be read", async () => {
    const { run, checkpoint } = backfill(1);
    const result = await run();
    expect(result?.totalErrors).toBe(1);
    expect(checkpoint()?.completed).toBeUndefined();
  });

  it("moves no checkpoint past a page the database did not take", async () => {
    const { archive, run, checkpoint } = backfill();
    archive
      .collection("Messages")
      .bulkWrite.mockRejectedValueOnce(new Error("connection closed"));
    await run();
    // The page after the lost one is saved; the next run still reads both.
    expect(archive.docs("Messages")).toHaveLength(1);
    expect(checkpoint()).toBeUndefined();
  });
});

describe("a live message", () => {
  const live = (content: string) => ({ id: "live-1", content }) as never;

  /** The next media copy waits until the returned function is called. */
  function holdNextCopy(): () => void {
    let finish = () => {};
    media.copy.mockReturnValueOnce(
      new Promise((resolve) => (finish = () => resolve({}))),
    );
    return () => finish();
  }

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
