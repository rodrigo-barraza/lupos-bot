// The process ends inside Docker's ten seconds with nothing lost that could
// still be written.

import ecosystem from "../../../ecosystem.config.cjs";

const order = vi.hoisted(() => [] as string[]);
const settle = vi.hoisted(() => vi.fn());

vi.mock("#root/services/discord/ArchiveWrites.ts", () => ({
  settleArchiveWrites: settle,
}));
vi.mock("#root/services/MongoService.ts", () => ({
  default: { closeAll: async () => order.push("mongo closed") },
}));
vi.mock("#root/wrappers/DiscordWrapper.ts", () => ({
  default: {
    clients: [
      {
        name: "lupos",
        client: { destroy: async () => order.push("discord closed") },
      },
    ],
  },
}));

type Shutdown = typeof import("../GracefulShutdown.ts");
type State = (typeof import("../discord/DiscordState.ts"))["default"];

let DiscordState: State;
let shutdown: Shutdown;
const exit = vi.fn();
const httpServer = { close: () => order.push("http closed") } as never;

beforeEach(async () => {
  vi.resetModules();
  // Each test ends a process of its own.
  DiscordState = (await import("../discord/DiscordState.ts")).default;
  shutdown = await import("../GracefulShutdown.ts");
  order.length = 0;
  settle.mockReset().mockImplementation(async () => {
    order.push("archive settled");
  });
  exit.mockReset();
  vi.spyOn(process, "exit").mockImplementation(exit as never);
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("shutDown", () => {
  it("lands the archive writes between the last event and the closed database", async () => {
    await shutdown.shutDown("SIGTERM received", 0, httpServer);
    expect(order).toEqual([
      "http closed",
      "discord closed",
      "archive settled",
      "mongo closed",
    ]);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("lets the running reply finish, and drops the queued ones", async () => {
    DiscordState.isProcessingQueue = true;
    DiscordState.queuedData.push({ message: { id: "next" } } as never);
    const ended = shutdown.shutDown("SIGTERM received", 0, httpServer);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(order).toEqual(["http closed"]);
    expect(DiscordState.queuedData).toHaveLength(0);

    DiscordState.isProcessingQueue = false;
    await vi.advanceTimersByTimeAsync(200);
    await ended;
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("ends in time whatever hangs, and only once", async () => {
    DiscordState.isProcessingQueue = true;
    settle.mockReturnValue(new Promise(() => {}));
    const ended = shutdown.shutDown("Failed start", 1, null);
    void shutdown.shutDown("SIGTERM received", 0, null);
    await vi.advanceTimersByTimeAsync(shutdown.SHUTDOWN_LIMIT_MS - 1_000);
    await ended;
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(shutdown.SHUTDOWN_LIMIT_MS).toBeLessThan(10_000);
  });

  it("is given its time by PM2 too", () => {
    for (const { kill_timeout } of ecosystem.apps) {
      expect(kill_timeout).toBeGreaterThan(shutdown.SHUTDOWN_LIMIT_MS);
    }
  });
});
