// What was said while the bot could not hear is read back, from the last
// moment the archive was known whole, for as long as that takes.

import { ChannelType, Collection, SnowflakeUtil } from "discord.js";
import { fakeArchive } from "#root/services/__tests__/support/fakeArchive.ts";

const gateway = vi.hoisted(() => ({ downSinceMs: null as number | null }));
const writes = vi.hoisted(() => ({
  kept: 0,
  lost: 0,
  oldestRunningMs: null as number | null,
}));

vi.mock("#root/wrappers/DiscordWrapper.ts", () => ({
  default: { getGatewayDownSinceMs: () => gateway.downSinceMs },
  isMessageContentWithheld: () => false,
}));
vi.mock("#root/services/MediaArchivalService.ts", () => ({
  default: { isAvailable: () => false },
}));
vi.mock("#root/services/discord/ArchiveWrites.ts", () => ({
  keptWriteCount: () => writes.kept,
  oldestRunningWriteMs: () => writes.oldestRunningMs,
  takeLostWriteCount: () => {
    const { lost } = writes;
    writes.lost = 0;
    return lost;
  },
}));

const { default: MessageArchive } = await import("../MessageArchive.ts");
const {
  catchUp,
  default: ArchiveCatchUp,
  FIRST_LOOKBACK_MS,
  LATE_ROUND_DELAY_MS,
  MAX_LOOKBACK_MS,
  moveMark,
  OVERLAP_MS,
  QUICK_ROUNDS,
  ROUND_DELAY_MS,
} = await import("../ArchiveCatchUp.ts");

const scrape = vi.spyOn(MessageArchive, "fetchAndSaveAllServerMessages");

const NOW = Date.parse("2026-06-01T12:00:00Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const CLEAN = { totalMessagesSaved: 3, totalErrors: 0, retryableErrors: 0 };
const FAILED = { ...CLEAN, totalErrors: 1, retryableErrors: 1 };

function channel(id: string, lastMessageMs: number | null) {
  return {
    id,
    type: ChannelType.GuildVoice,
    isTextBased: () => true,
    lastMessageId:
      lastMessageMs === null
        ? null
        : SnowflakeUtil.generate({ timestamp: lastMessageMs }).toString(),
  };
}

type FakeChannel = { id: string };

function clientWith(channels: FakeChannel[], guildFields = {}) {
  const guild = {
    id: "guild",
    name: "guild",
    available: true,
    channels: {
      cache: new Collection(channels.map((entry) => [entry.id, entry])),
      fetchActiveThreads: vi.fn(async () => ({
        threads: new Map<string, FakeChannel>(),
      })),
    },
    ...guildFields,
  };
  const handlers: Record<string, () => void> = {};
  const client = {
    guilds: { cache: new Map([["guild", guild]]) },
    on: (event: string, handler: () => void) => (handlers[event] = handler),
  };
  return { client: client as never, guild, handlers };
}

const markedAt = (archive: ReturnType<typeof fakeArchive>) =>
  archive.docs("BotState")[0]?.at as Date | undefined;

function archiveMarkedAt(ms: number) {
  const archive = fakeArchive();
  archive.docs("BotState").push({ _id: "archiveMark", at: new Date(ms) });
  return archive;
}

const optionsOf = (call: number) => scrape.mock.calls[call][3] ?? {};
const readBackTo = (call: number) =>
  Date.parse(optionsOf(call).dateLimit as string);
const readChannels = (call: number) => [
  ...(optionsOf(call).channels?.keys() ?? []),
];

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  gateway.downSinceMs = null;
  Object.assign(writes, { kept: 0, lost: 0, oldestRunningMs: null });
  scrape.mockReset().mockResolvedValue(CLEAN as never);
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
});

afterEach(() => vi.useRealTimers());

describe("catchUp", () => {
  it("reads every channel with something newer than the mark", async () => {
    const archive = archiveMarkedAt(NOW - 60 * MINUTE);
    const { client } = clientWith([
      channel("quiet", NOW - 3 * DAY),
      channel("older", NOW - 30 * MINUTE),
      channel("newest", NOW - MINUTE),
      channel("empty", null),
    ]);
    await catchUp(client, archive.mongo);
    expect(scrape).toHaveBeenCalledTimes(1);
    expect(scrape.mock.calls[0][2]).toBe("guild");
    expect(optionsOf(0).autoResume).toBe(false);
    expect(readChannels(0)).toEqual(["older", "newest"]);
    expect(readBackTo(0)).toBe(NOW - 60 * MINUTE - OVERLAP_MS);
  });

  it("reads all active channels, however many there are", async () => {
    const active = Array.from({ length: 250 }, (_, index) =>
      channel(`c${index}`, NOW),
    );
    const { client } = clientWith(active);
    await catchUp(client, archiveMarkedAt(NOW - MINUTE).mongo);
    expect(readChannels(0)).toHaveLength(250);
  });

  it("reads a thread that was archived while the bot was away", async () => {
    const thread = {
      ...channel("thread", NOW - 10 * MINUTE),
      archiveTimestamp: NOW - 5 * MINUTE,
    };
    const parent = {
      ...channel("parent", null),
      type: ChannelType.GuildForum,
      threads: {
        fetchArchived: async () => ({
          threads: new Map([["thread", thread]]),
          hasMore: false,
        }),
      },
    };
    const { client } = clientWith([parent]);
    await catchUp(client, archiveMarkedAt(NOW - 60 * MINUTE).mongo);
    expect(readChannels(0)).toEqual(["thread"]);
  });

  it("reads a bounded stretch, and names the span it leaves out", async () => {
    const { client } = clientWith([channel("general", NOW)]);
    await catchUp(client, fakeArchive().mongo);
    expect(readBackTo(0)).toBe(NOW - FIRST_LOOKBACK_MS);
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("nothing said before 2026-05-31T12:00:00.000Z"),
    );

    await catchUp(client, archiveMarkedAt(NOW - 90 * DAY).mongo);
    expect(readBackTo(1)).toBe(NOW - MAX_LOOKBACK_MS);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(
        "from 2026-03-03T11:55:00.000Z to 2026-05-25T12:00:00.000Z",
      ),
    );
  });
});

describe("a catch-up that fails", () => {
  it("goes on from the same moment without end, and the mark stands still", async () => {
    const archive = fakeArchive();
    const { client } = clientWith([channel("general", NOW)]);
    scrape.mockResolvedValue(FAILED as never);
    const done = catchUp(client, archive.mongo);
    await vi.advanceTimersByTimeAsync((QUICK_ROUNDS - 1) * ROUND_DELAY_MS);
    expect(scrape).toHaveBeenCalledTimes(QUICK_ROUNDS);
    await vi.advanceTimersByTimeAsync(20 * LATE_ROUND_DELAY_MS);
    expect(scrape).toHaveBeenCalledTimes(QUICK_ROUNDS + 20);
    await moveMark(client, archive.mongo);
    expect(markedAt(archive)).toBeUndefined();

    scrape.mockRejectedValueOnce(new Error("no connection"));
    scrape.mockResolvedValue(CLEAN as never);
    await vi.advanceTimersByTimeAsync(2 * LATE_ROUND_DELAY_MS);
    await done;
    expect(readBackTo(scrape.mock.calls.length - 1)).toBe(
      NOW - FIRST_LOOKBACK_MS,
    );
    await moveMark(client, archive.mongo);
    expect(markedAt(archive)).toEqual(new Date());
  });

  it("is one that could not list the threads, or whose server is down", async () => {
    const { client, guild } = clientWith([channel("general", NOW)], {
      available: false,
    });
    const done = catchUp(client, archiveMarkedAt(NOW - DAY).mongo);
    await vi.advanceTimersByTimeAsync(0);
    expect(scrape).not.toHaveBeenCalled();

    guild.available = true;
    guild.channels.fetchActiveThreads.mockRejectedValueOnce(new Error("503"));
    await vi.advanceTimersByTimeAsync(ROUND_DELAY_MS);
    expect(scrape).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(ROUND_DELAY_MS);
    await done;
    expect(scrape).toHaveBeenCalledTimes(2);
  });

  it("is not one that only met what fails every time", async () => {
    const { client, guild } = clientWith([channel("general", NOW)]);
    guild.channels.fetchActiveThreads.mockRejectedValueOnce(
      Object.assign(new Error("Missing Access"), { status: 403 }),
    );
    scrape.mockResolvedValue({ ...FAILED, retryableErrors: 0 } as never);
    await catchUp(client, archiveMarkedAt(NOW - DAY).mongo);
    expect(scrape).toHaveBeenCalledTimes(1);
  });
});

describe("moveMark", () => {
  const { client } = clientWith([channel("general", NOW)]);

  it("moves to now while everything lands", async () => {
    const archive = archiveMarkedAt(NOW - DAY);
    await moveMark(client, archive.mongo);
    expect(markedAt(archive)).toEqual(new Date(NOW));
  });

  it("moves no further than the oldest save that still runs", async () => {
    const archive = archiveMarkedAt(NOW - DAY);
    writes.oldestRunningMs = NOW - 20 * MINUTE;
    await moveMark(client, archive.mongo);
    expect(markedAt(archive)).toEqual(new Date(NOW - 20 * MINUTE));
  });

  it("stands still while the gateway is down or a write waits", async () => {
    const archive = archiveMarkedAt(NOW - DAY);
    gateway.downSinceMs = NOW - MINUTE;
    await moveMark(client, archive.mongo);
    gateway.downSinceMs = null;
    writes.kept = 1;
    await moveMark(client, archive.mongo);
    expect(markedAt(archive)).toEqual(new Date(NOW - DAY));
  });

  it("stands still after a lost write until a round got everything", async () => {
    const archive = archiveMarkedAt(NOW - 60 * MINUTE);
    scrape.mockResolvedValueOnce(FAILED as never);
    writes.lost = 2;
    const done = moveMark(client, archive.mongo);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await moveMark(client, archive.mongo);
    expect(markedAt(archive)).toEqual(new Date(NOW - 60 * MINUTE));
    await vi.advanceTimersByTimeAsync(ROUND_DELAY_MS);
    await done;
    expect(scrape).toHaveBeenCalledTimes(2);
    await moveMark(client, archive.mongo);
    expect(markedAt(archive)).toEqual(new Date());
  });
});

describe("start", () => {
  it("catches up at boot and on every session that starts over", async () => {
    const archive = archiveMarkedAt(NOW - DAY);
    const { client, handlers } = clientWith([channel("general", NOW)]);
    await ArchiveCatchUp.start(client, archive.mongo);
    expect(scrape).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(markedAt(archive)).toEqual(new Date(NOW + MINUTE));
    handlers.shardReady();
    await vi.advanceTimersByTimeAsync(0);
    expect(scrape).toHaveBeenCalledTimes(2);
    expect(readBackTo(1)).toBe(NOW + MINUTE - OVERLAP_MS);
  });

  it("ensures the unique message id first, and goes on without it", async () => {
    const archive = archiveMarkedAt(NOW - DAY);
    const { createIndex } = archive.collection("Messages");
    let scrapedBefore = -1;
    createIndex.mockImplementationOnce(async () => {
      scrapedBefore = scrape.mock.calls.length;
      throw new Error("index refused");
    });
    const { client } = clientWith([channel("general", NOW)]);
    await ArchiveCatchUp.start(client, archive.mongo);
    expect(createIndex).toHaveBeenCalledWith(
      { id: 1 },
      expect.objectContaining({ unique: true }),
    );
    expect(scrapedBefore).toBe(0);
    expect(scrape).toHaveBeenCalledTimes(1);
  });
});
