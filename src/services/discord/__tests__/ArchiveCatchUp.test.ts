// What was said while the bot could not hear is read back, from the last
// moment the archive was known whole.

import { SnowflakeUtil } from "discord.js";
import { fakeArchive } from "#root/services/__tests__/support/fakeArchive.ts";

const gateway = vi.hoisted(() => ({ downSinceMs: null as number | null }));
const writes = vi.hoisted(() => ({ kept: 0, lost: 0 }));
const scrape = vi.hoisted(() => vi.fn());

vi.mock("#root/wrappers/DiscordWrapper.ts", () => ({
  default: { getGatewayDownSinceMs: () => gateway.downSinceMs },
}));
vi.mock("#root/services/discord/ArchiveWrites.ts", () => ({
  keptWriteCount: () => writes.kept,
  takeLostWriteCount: () => {
    const { lost } = writes;
    writes.lost = 0;
    return lost;
  },
}));
vi.mock("#root/services/discord/MessageArchive.ts", () => ({
  default: { fetchAndSaveAllServerMessages: scrape },
}));

const {
  catchUp,
  default: ArchiveCatchUp,
  FIRST_LOOKBACK_MS,
  MAX_LOOKBACK_MS,
  MAX_ROUNDS,
  moveMark,
  OVERLAP_MS,
  ROUND_DELAY_MS,
} = await import("../ArchiveCatchUp.ts");

const NOW = Date.parse("2026-06-01T12:00:00Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const CLEAN = { totalMessagesSaved: 3, totalErrors: 0 };

function channel(id: string, lastMessageMs: number | null, readable = true) {
  return {
    id,
    isTextBased: () => true,
    viewable: readable,
    lastMessageId:
      lastMessageMs === null
        ? null
        : SnowflakeUtil.generate({ timestamp: lastMessageMs }).toString(),
  };
}

function clientWith(channels: ReturnType<typeof channel>[]) {
  const cache = new Map(channels.map((entry) => [entry.id, entry]));
  const guild = { id: "guild", channels: { cache } };
  const handlers: Record<string, () => void> = {};
  const client = {
    guilds: { cache: new Map([["guild", guild]]) },
    on: (event: string, handler: () => void) => (handlers[event] = handler),
  };
  return { client: client as never, handlers };
}

const markedAt = (archive: ReturnType<typeof fakeArchive>) =>
  archive.docs("BotState")[0]?.at as Date | undefined;

function archiveMarkedAt(ms: number) {
  const archive = fakeArchive();
  archive.docs("BotState").push({ _id: "archiveMark", at: new Date(ms) });
  return archive;
}

const readBackTo = (call: number) =>
  Date.parse(scrape.mock.calls[call][3].dateLimit);

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  gateway.downSinceMs = null;
  writes.kept = 0;
  writes.lost = 0;
  scrape.mockReset().mockResolvedValue(CLEAN);
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("catchUp", () => {
  it("reads every channel with something newer than the mark, newest first", async () => {
    const archive = archiveMarkedAt(NOW - 60 * MINUTE);
    const { client } = clientWith([
      channel("quiet", NOW - 3 * DAY),
      channel("older", NOW - 30 * MINUTE),
      channel("newest", NOW - MINUTE),
      channel("hidden", NOW - MINUTE, false),
      channel("empty", null),
    ]);
    await catchUp(client, archive.mongo);
    expect(scrape).toHaveBeenCalledTimes(1);
    expect(scrape.mock.calls[0][2]).toBe("guild");
    expect(scrape.mock.calls[0][3]).toMatchObject({
      channelIds: ["newest", "older"],
      autoResume: false,
    });
    expect(readBackTo(0)).toBe(NOW - 60 * MINUTE - OVERLAP_MS);
  });

  it("reads a bounded stretch without a mark, and after a very long absence", async () => {
    const { client } = clientWith([channel("general", NOW)]);
    await catchUp(client, fakeArchive().mongo);
    expect(readBackTo(0)).toBe(NOW - FIRST_LOOKBACK_MS);
    await catchUp(client, archiveMarkedAt(NOW - 90 * DAY).mongo);
    expect(readBackTo(1)).toBe(NOW - MAX_LOOKBACK_MS);
  });

  it("tries again after errors, then stops", async () => {
    const { client } = clientWith([channel("general", NOW)]);
    scrape
      .mockResolvedValueOnce({ totalMessagesSaved: 0, totalErrors: 1 })
      .mockRejectedValueOnce(new Error("no connection"));
    const done = catchUp(client, fakeArchive().mongo);
    await vi.advanceTimersByTimeAsync(2 * ROUND_DELAY_MS);
    await done;
    expect(scrape).toHaveBeenCalledTimes(3);

    scrape.mockReset().mockResolvedValue({ totalErrors: 1 });
    const failing = catchUp(client, fakeArchive().mongo);
    await vi.advanceTimersByTimeAsync(MAX_ROUNDS * ROUND_DELAY_MS);
    await failing;
    expect(scrape).toHaveBeenCalledTimes(MAX_ROUNDS);
  });
});

describe("moveMark", () => {
  const { client } = clientWith([channel("general", NOW)]);

  it("moves to now while everything lands", async () => {
    const archive = archiveMarkedAt(NOW - DAY);
    await moveMark(client, archive.mongo);
    expect(markedAt(archive)).toEqual(new Date(NOW));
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

  it("reads back instead of moving when a write was lost", async () => {
    const archive = archiveMarkedAt(NOW - 60 * MINUTE);
    writes.lost = 2;
    await moveMark(client, archive.mongo);
    expect(scrape).toHaveBeenCalledTimes(1);
    expect(markedAt(archive)).toEqual(new Date(NOW - 60 * MINUTE));
    await moveMark(client, archive.mongo);
    expect(markedAt(archive)).toEqual(new Date(NOW));
  });

  it("stands still until the catch-up under way is done", async () => {
    const archive = archiveMarkedAt(NOW - DAY);
    let finish = (_: unknown) => {};
    scrape.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const done = catchUp(client, archive.mongo);
    await vi.advanceTimersByTimeAsync(0);
    await moveMark(client, archive.mongo);
    expect(markedAt(archive)).toEqual(new Date(NOW - DAY));
    finish(CLEAN);
    await done;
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
});
