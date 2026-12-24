// The rescrape command: its exit code says whether every message is in the
// archive, and it ends only once the live writes beside it have landed.

const order = vi.hoisted(() => [] as string[]);
vi.mock("#root/wrappers/DiscordWrapper.ts", () => ({
  default: {
    clients: [
      { name: "lupos", client: { destroy: async () => order.push("discord") } },
    ],
  },
  isMessageContentWithheld: () => false,
}));
vi.mock("#root/services/MediaArchivalService.ts", () => ({
  default: { isAvailable: () => false },
}));
vi.mock("#root/services/MongoService.ts", () => ({
  default: { closeAll: async () => order.push("mongo") },
}));

const { default: MessageArchive } = await import("../MessageArchive.ts");
const archiveWrites = await import("../ArchiveWrites.ts");
const scrape = vi.spyOn(MessageArchive, "fetchAndSaveAllServerMessages");
const WHOLE = { totalErrors: 0, closedChannelIds: [], foundChannelIds: [] };

const guilds = new Map<string, { name: string; available: boolean }>();
const client = { guilds: { cache: guilds } } as never;
const localMongo = {} as never;
const exit = vi.fn();

beforeEach(() => {
  // Each command ends a process of its own.
  vi.resetModules();
  vi.doMock("#root/services/discord/MessageArchive.ts", () => ({
    default: MessageArchive,
  }));
  vi.doMock("#root/services/discord/ArchiveWrites.ts", () => archiveWrites);
  order.length = 0;
  exit.mockReset();
  scrape.mockReset().mockResolvedValue(WHOLE as never);
  guilds.clear();
  guilds.set("1", { name: "first", available: true });
  guilds.set("2", { name: "second", available: true });
  vi.spyOn(process, "exit").mockImplementation(exit as never);
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
});

async function rescrape(options = {}) {
  const { rescrapeChannels } = await import("../ChannelRescrape.ts");
  await rescrapeChannels(client, { localMongo, ...options });
}

const reported = () =>
  vi
    .mocked(console.error)
    .mock.calls.map(([line]) => String(line))
    .join("\n");

describe("rescrape:channels", () => {
  it("exits 0 when every server was read whole", async () => {
    await rescrape({ dateLimit: null, guildIds: null, channelIds: null });
    expect(scrape.mock.calls.map(([, , guildId]) => guildId)).toEqual([
      "1",
      "2",
    ]);
    expect(scrape.mock.calls[0][3]?.dateLimit).toBe("2025-01-01");
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("names the servers it did not read whole and exits 1", async () => {
    scrape
      .mockResolvedValueOnce({ ...WHOLE, totalErrors: 2 } as never)
      .mockRejectedValueOnce(new Error("no database"));
    await rescrape();
    expect(reported()).toContain('"first" (1): 2 error(s)');
    expect(reported()).toContain('"second" (2): no database');
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("counts a server that is down, unknown, or closed where it was asked to read", async () => {
    guilds.set("1", { name: "first", available: false });
    scrape
      .mockResolvedValueOnce({
        ...WHOLE,
        closedChannelIds: ["general"],
        foundChannelIds: ["general"],
      } as never)
      .mockResolvedValueOnce(undefined);
    await rescrape({ guildIds: ["1", "2", "3"], channelIds: ["general"] });
    expect(reported()).toContain('"first" (1): Discord has it down');
    expect(reported()).toContain('"second" (2): closed to the bot: general');
    expect(reported()).toContain('"3" (3): the bot is not in it');
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("names the channels it was asked for that no server has, and exits 1", async () => {
    scrape
      .mockResolvedValueOnce({ ...WHOLE, foundChannelIds: ["11"] } as never)
      .mockResolvedValueOnce({ ...WHOLE, foundChannelIds: ["22"] } as never);
    await rescrape({ channelIds: ["11", "22"] });
    expect(exit).toHaveBeenLastCalledWith(0);

    vi.resetModules();
    scrape.mockResolvedValueOnce({
      ...WHOLE,
      foundChannelIds: ["11"],
    } as never);
    await rescrape({ channelIds: ["11", "33"] });
    expect(reported()).toContain("channel 33: no server read has it");
    expect(reported()).not.toContain("channel 11");
    expect(exit).toHaveBeenLastCalledWith(1);
  });

  it("lets a live write land before the database is closed", async () => {
    void archiveWrites.inMessageOrder(["live"], async () => {
      await vi.waitFor(() => expect(order).toContain("discord"), {
        timeout: 4_000,
      });
      // Time enough for a shutdown that does not wait to close the database.
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push("live write");
    });
    await rescrape();
    expect(order).toEqual(["discord", "live write", "mongo"]);
    expect(exit).toHaveBeenCalledWith(0);
  });
});
