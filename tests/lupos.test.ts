// The entry point: what could not start ends its process with exit code 1,
// so that Docker starts the live bot again and whoever started a one-off
// mode sees that it failed.

const calls = vi.hoisted(() => ({
  shutDown: vi.fn(),
  initializeBotLupos: vi.fn(),
  oneOff: vi.fn(),
  watchDatabase: vi.fn(),
  ensureIndexes: vi.fn(),
  startCommandSync: vi.fn(),
  readyListeners: [] as (() => void)[],
  initMinio: vi.fn(),
}));
const minioSettings = vi.hoisted(() => ({
  MINIO_ENDPOINT: "",
  MINIO_ACCESS_KEY: "key",
  MINIO_SECRET_KEY: "secret",
  MINIO_BUCKET_NAME: "bucket",
}));

// Loaded anew for every start, the real one takes seconds each time.
vi.mock("discord.js", () => ({ Events: { ClientReady: "clientReady" } }));
vi.mock("#root/config.ts", () => ({
  default: Object.assign(minioSettings, {
    SERVER_PORT: 1337,
    ALLOWED_ORIGINS: [],
  }),
  validateConfig: vi.fn(),
}));
vi.mock("#root/services/DiscordService.ts", () => ({
  default: {
    initializeBotLupos: calls.initializeBotLupos,
    cloneMessages: calls.oneOff,
    rescrapeChannels: calls.oneOff,
    deleteDuplicateMessages: calls.oneOff,
    deleteNewAccounts: calls.oneOff,
    purgeYoungAccounts: calls.oneOff,
    sweepForbiddenCombo: calls.oneOff,
    initializeBotLuposReports: calls.oneOff,
  },
}));
vi.mock("#root/services/GracefulShutdown.ts", () => ({
  shutDown: calls.shutDown,
}));
vi.mock("#root/wrappers/MinioWrapper.ts", () => ({
  default: { isAvailable: () => true, init: calls.initMinio },
}));
vi.mock("#root/wrappers/DiscordWrapper.ts", () => ({
  default: {
    getClient: () => ({
      once: (_event: string, listener: () => void) =>
        calls.readyListeners.push(listener),
    }),
  },
}));
vi.mock("#root/services/MongoService.ts", () => ({
  default: { getClient: () => ({}) },
}));
vi.mock("#root/services/MediaArchivalService.ts", () => ({
  default: { ensureIndexes: calls.ensureIndexes },
}));
vi.mock("#root/services/HeartbeatService.ts", () => ({
  default: { startHeartbeat: vi.fn(), watchDatabase: calls.watchDatabase },
}));
vi.mock("#root/services/AvatarSyncService.ts", () => ({
  default: { startAvatarSync: vi.fn() },
}));
vi.mock("#root/services/CommandSyncService.ts", () => ({
  default: { startCommandSync: calls.startCommandSync },
}));
vi.mock("#root/formatters/LogFormatter.ts", () => ({
  default: { luposInitializing: () => [] },
}));
vi.mock("#root/services/services.ts", () => ({ default: vi.fn() }));
vi.mock("express", () => ({
  default: Object.assign(
    () => ({ get: vi.fn(), use: vi.fn(), listen: vi.fn() }),
    { json: vi.fn(), urlencoded: vi.fn() },
  ),
}));

const realArguments = process.argv;

async function startProcess(...args: string[]) {
  process.argv = ["node", "lupos.ts", ...args];
  vi.resetModules();
  await import("#root/lupos.ts");
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function isolateProcess() {
  // The process-wide handlers belong to the bot, not to the test runner.
  vi.spyOn(process, "on").mockReturnThis();
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
}

// The first start compiles its modules, which outlasts a test's time on a
// busy machine.
beforeAll(async () => {
  isolateProcess();
  await startProcess();
}, 60_000);

beforeEach(() => {
  vi.clearAllMocks();
  calls.readyListeners.length = 0;
  isolateProcess();
});

afterEach(() => {
  process.argv = realArguments;
  vi.restoreAllMocks();
});

describe("a start that fails", () => {
  it.each([[[]], [["mode=services"]], [["mode=messages"]]])(
    "ends the live bot with exit code 1 (%j)",
    async (args) => {
      calls.initializeBotLupos.mockRejectedValueOnce(new Error("no database"));
      await startProcess(...args);
      expect(calls.shutDown).toHaveBeenCalledTimes(1);
      expect(calls.shutDown.mock.calls[0][1]).toBe(1);
    },
  );

  it.each([
    "clone:messages",
    "rescrape:channels",
    "delete:duplicates",
    "delete:newAccounts",
    "purge:youngAccounts",
    "sweep:forbiddenCombo",
    "reports",
  ])("ends the one-off mode %s with exit code 1", async (mode) => {
    calls.oneOff.mockRejectedValueOnce(new Error("no database"));
    await startProcess(`mode=${mode}`);
    expect(calls.initializeBotLupos).not.toHaveBeenCalled();
    expect(calls.shutDown).toHaveBeenCalledTimes(1);
    expect(calls.shutDown.mock.calls[0][1]).toBe(1);
  });
});

describe("a start that never settles", () => {
  const never = () => new Promise(() => {});
  // The import and startProcess need a clock that runs.
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => {
    vi.useRealTimers();
    minioSettings.MINIO_ENDPOINT = "";
  });

  it("ends a one-off mode with exit code 1 also while MinIO is set up", async () => {
    minioSettings.MINIO_ENDPOINT = "http://minio";
    calls.initMinio.mockImplementationOnce(never);
    await startProcess("mode=rescrape:channels");
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(calls.oneOff).not.toHaveBeenCalled();
    expect(calls.shutDown).toHaveBeenCalledTimes(1);
    expect(calls.shutDown.mock.calls[0][1]).toBe(1);
  });

  it("does not end the live bot while MinIO is set up", async () => {
    minioSettings.MINIO_ENDPOINT = "http://minio";
    calls.initMinio.mockImplementationOnce(never);
    await startProcess("mode=services");
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(calls.shutDown).not.toHaveBeenCalled();
  });

  it("ends a one-off mode with exit code 1", async () => {
    calls.oneOff.mockImplementationOnce(never);
    await startProcess("mode=rescrape:channels");
    expect(calls.shutDown).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(calls.shutDown).toHaveBeenCalledTimes(1);
    expect(calls.shutDown.mock.calls[0][1]).toBe(1);
  });

  it("does not end the live bot", async () => {
    calls.initializeBotLupos.mockImplementationOnce(never);
    await startProcess();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(calls.shutDown).not.toHaveBeenCalled();
  });

  it("no longer matters once a one-off mode has started", async () => {
    await startProcess("mode=rescrape:channels");
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(calls.shutDown).not.toHaveBeenCalled();
  });
});

describe("a stopped process", () => {
  it.each([
    ["the live bot", [], 0],
    ["a rescrape, which is not complete then", ["mode=rescrape:channels"], 1],
  ])("exits %s with its own code", async (_what, args, exitCode) => {
    await startProcess(...args);
    const [, stop] = vi
      .mocked(process.on)
      .mock.calls.find(
        ([signal]) => (signal as string) === "SIGTERM",
      ) as unknown as [string, () => void];
    stop();
    expect(calls.shutDown.mock.calls[0][1]).toBe(exitCode);
  });
});

describe("a start that succeeds", () => {
  it("then follows the database, checks the media index and waits for Discord", async () => {
    await startProcess();
    expect(calls.shutDown).not.toHaveBeenCalled();
    expect(calls.watchDatabase).toHaveBeenCalledTimes(1);
    expect(calls.ensureIndexes).toHaveBeenCalledTimes(1);
    // However long the login takes, commands are synced once it is over.
    expect(calls.startCommandSync).not.toHaveBeenCalled();
    for (const listener of calls.readyListeners) listener();
    expect(calls.startCommandSync).toHaveBeenCalledTimes(1);
  });
});
