// A backfill reads every channel and thread that can hold a message posted
// since its date: archived threads included, private ones without Manage
// Threads too.

vi.mock("#root/wrappers/DiscordWrapper.ts", () => ({
  isMessageContentWithheld: vi.fn(() => false),
}));
vi.mock("#root/services/MediaArchivalService.ts", () => ({
  default: { isAvailable: () => false },
}));

import { ChannelType } from "discord.js";
const { archivableChannels } = await import("../MessageArchive.ts");

const since = new Date("2026-12-10T00:00:00Z");
const at = (iso: string) => new Date(iso).getTime();

function thread(id: string, archivedAt: string) {
  return { id, archiveTimestamp: at(archivedAt) };
}

function page(threads: { id: string }[], hasMore: boolean) {
  return { threads: new Map(threads.map((t) => [t.id, t])), hasMore };
}

function guildWith(parent: Record<string, unknown>) {
  const general = { id: "1", isTextBased: () => true };
  return {
    name: "g",
    channels: {
      cache: new Map([
        ["1", general],
        ["2", parent],
      ]),
      fetchActiveThreads: vi.fn(async () => ({
        threads: new Map([["9", { id: "9" }]]),
      })),
    },
  } as never;
}

describe("archivableChannels", () => {
  it("lists channels, active threads, and archived threads down to the date", async () => {
    const fetchArchived = vi.fn(async ({ type }: { type: string }) =>
      type === "public"
        ? page(
            [
              thread("p1", "2026-12-14T00:00:00Z"),
              thread("p2", "2026-12-01T00:00:00Z"),
            ],
            true,
          )
        : page([thread("q1", "2026-12-12T00:00:00Z")], false),
    );
    const parent = {
      id: "2",
      name: "text",
      type: ChannelType.GuildText,
      isTextBased: () => true,
      threads: { fetchArchived },
    };
    const channels = await archivableChannels(guildWith(parent), since);
    expect([...channels.keys()].sort()).toEqual(["1", "2", "9", "p1", "q1"]);
    // The public walk stopped at the first thread archived before the date.
    expect(
      fetchArchived.mock.calls.filter(([o]) => o.type === "public"),
    ).toHaveLength(1);
  });

  it("falls back to joined private threads, read to the end and filtered one by one", async () => {
    const fetchArchived = vi.fn(
      async ({
        type,
        fetchAll,
        before,
      }: {
        type: string;
        fetchAll: boolean;
        before?: { id: string };
      }) => {
        if (type === "public") return page([], false);
        if (fetchAll) throw new Error("Missing Permissions");
        return before
          ? page([thread("j3", "2026-12-13T00:00:00Z")], false)
          : page(
              [
                thread("j1", "2026-12-11T00:00:00Z"),
                thread("j2", "2026-11-01T00:00:00Z"),
              ],
              true,
            );
      },
    );
    const parent = {
      id: "2",
      name: "text",
      type: ChannelType.GuildText,
      isTextBased: () => true,
      threads: { fetchArchived },
    };
    const channels = await archivableChannels(guildWith(parent), since);
    expect(channels.has("j1")).toBe(true);
    expect(channels.has("j2")).toBe(false);
    expect(channels.has("j3")).toBe(true);
  });

  it("never asks a forum for private threads", async () => {
    const fetchArchived = vi.fn(async () => page([], false));
    const forum = {
      id: "2",
      name: "forum",
      type: ChannelType.GuildForum,
      isTextBased: () => false,
      threads: { fetchArchived },
    };
    await archivableChannels(guildWith(forum), since);
    expect(fetchArchived.mock.calls.map(([o]) => o.type)).toEqual(["public"]);
  });
});
