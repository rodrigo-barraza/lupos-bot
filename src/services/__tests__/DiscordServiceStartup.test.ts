// The start of the live bot: Discord is reached last, when everything its
// first event needs stands, and one job that cannot start keeps no other
// from starting.

const { step, steps, jobs } = vi.hoisted(() => {
  const steps: string[] = [];
  /** A module method that only notes that it was called. */
  const step = (name: string, result?: unknown) =>
    vi.fn((..._args: unknown[]): unknown => {
      steps.push(name);
      return result;
    });
  const jobs = {
    archive: step("archive catch-up"),
    birthday: step("birthday"),
    react: step("react"),
    reminders: step("reminders"),
    roles: step("role picker"),
    timeOut: step("time out"),
    voiceGold: step("voice gold"),
  };
  return { step, steps, jobs };
});

const mongo = vi.hoisted(() => ({
  db: () => ({ collection: () => ({ createIndex: async () => "ok" }) }),
}));
const createMongo = vi.hoisted(() => vi.fn());
const logInTask = vi.hoisted(() => vi.fn());
const onReady = vi.hoisted(() => ({
  run: undefined as ((client: unknown, args: unknown) => unknown) | undefined,
}));

vi.mock("#root/config.ts", () => ({
  default: {
    LUPOS_TOKEN: "token",
    DATABASE_URL: "mongodb://nowhere",
    ROLE_ID_BIRTHDAY_MONTH: "1",
    EMOJI_ID_FLAG: "2",
    ROLE_ID_FLAG: "3",
  },
}));
vi.mock("#root/wrappers/DiscordWrapper.ts", () => ({
  default: {
    clients: [],
    createClient: step("create client", {}),
    getClient: () => ({}),
    login: step("login"),
    loginOrThrow: logInTask,
  },
  assertGuildMembersIntent: vi.fn(),
  hasGatewayIntent: () => true,
  isMessageContentWithheld: () => false,
}));
vi.mock("#root/services/MongoService.ts", () => ({
  default: { createClient: createMongo, getClient: () => mongo },
}));
vi.mock("#root/services/BotSettingsService.ts", () => ({
  default: { initialize: step("settings") },
}));
vi.mock("#root/services/DiscordUtilityService.ts", () => ({
  default: new Proxy(
    {
      getAllGuilds: () => new Map(),
      onEventClientReady: (
        _client: unknown,
        _args: unknown,
        run: typeof onReady.run,
      ) => {
        steps.push("listen for ready");
        onReady.run = run;
      },
    } as Record<string | symbol, unknown>,
    { get: (known, name) => known[name] ?? vi.fn() },
  ),
}));

vi.mock("#root/services/discord/ArchiveCatchUp.ts", () => ({
  default: { prepare: step("first archive mark"), start: jobs.archive },
}));
vi.mock("#root/services/discord/RolePicker.ts", () => ({
  generateRolesEmbedMessage: jobs.roles,
}));
vi.mock("#root/jobs/scheduled/BirthdayJob.ts", () => ({
  default: { startJob: jobs.birthday },
}));
vi.mock("#root/jobs/scheduled/RemindersJob.ts", () => ({
  default: { startJob: jobs.reminders },
}));
vi.mock("#root/jobs/event-driven/ReactJob.ts", () => ({
  default: { startJob: jobs.react },
}));
vi.mock("#root/jobs/scheduled/PermanentTimeOutJob.ts", () => ({
  default: { startJob: jobs.timeOut },
}));
vi.mock("#root/services/discord/LaughOnlyAutoMod.ts", () => ({
  default: { start: vi.fn(), onExecution: vi.fn() },
}));
vi.mock("#root/commands/utility/gold/activityGold.ts", () => ({
  default: { startVoiceGoldSweep: jobs.voiceGold },
}));
vi.mock("#root/commands/utility/deathroll/persistence.ts", () => ({
  reconcileInterruptedGames: vi.fn(),
}));
vi.mock("#root/commands/utility/deathroll/royalePersistence.ts", () => ({
  reconcileInterruptedRoyales: vi.fn(),
}));
vi.mock("#root/commands/utility/heist/heistPersistence.ts", () => ({
  reconcileInterruptedHeists: vi.fn(),
}));

import fs from "node:fs";
const { default: DiscordService } = await import("../DiscordService.ts");

beforeEach(() => {
  steps.length = 0;
  createMongo.mockReset().mockImplementation(async () => {
    steps.push("mongo");
    return mongo;
  });
  logInTask.mockReset().mockImplementation(async () => {
    steps.push("login of a task");
  });
  // The command files are not what starts here.
  vi.spyOn(fs, "readdirSync").mockReturnValue([]);
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
});

afterEach(() => vi.restoreAllMocks());

describe("initializeBotLupos", () => {
  it("logs in after the database, the settings and the listeners", async () => {
    await DiscordService.initializeBotLupos();
    expect(steps).toEqual([
      "create client",
      "mongo",
      "settings",
      // Before any live message can be the newest archived one.
      "first archive mark",
      "listen for ready",
      "login",
    ]);
  });

  it("never reaches Discord when the database cannot be reached", async () => {
    createMongo.mockRejectedValue(new Error("no database"));
    await expect(DiscordService.initializeBotLupos()).rejects.toThrow(
      "no database",
    );
    expect(steps).not.toContain("login");
  });
});

describe("a one-off mode", () => {
  const modes = [
    "cloneMessages",
    "rescrapeChannels",
    "deleteDuplicateMessages",
    "deleteNewAccounts",
    "purgeYoungAccounts",
    "sweepForbiddenCombo",
    "initializeBotLuposReports",
  ] as const;

  it.each(modes)("%s listens before it logs in", async (mode) => {
    await DiscordService[mode]();
    expect(steps.slice(-2)).toEqual(["listen for ready", "login of a task"]);
  });

  it.each(modes)("%s fails when Discord refuses the login", async (mode) => {
    logInTask.mockRejectedValue(new Error("refused"));
    await expect(DiscordService[mode]()).rejects.toThrow("refused");
  });

  it.each(modes.filter((mode) => !/Accounts|Combo/.test(mode)))(
    "%s fails when the database cannot be reached",
    async (mode) => {
      createMongo.mockRejectedValue(new Error("no database"));
      await expect(DiscordService[mode]()).rejects.toThrow("no database");
      expect(logInTask).not.toHaveBeenCalled();
    },
  );
});

describe("a ready bot", () => {
  const start = async () => {
    await DiscordService.initializeBotLupos();
    steps.length = 0;
    await onReady.run?.({}, { mongo });
    await vi.waitFor(() => expect(steps).toContain("reminders"));
  };
  const EVERYTHING = [
    "archive catch-up",
    "birthday",
    "react",
    "reminders",
    "role picker",
    "time out",
    "voice gold",
  ];

  it("starts every job", async () => {
    await start();
    expect([...steps].sort()).toEqual(EVERYTHING);
  });

  it("starts the others when some fail, at once or later", async () => {
    jobs.roles.mockImplementationOnce(() => Promise.reject(new Error("embed")));
    jobs.birthday.mockImplementationOnce(() => {
      throw new Error("birthday");
    });
    await start();
    expect([...steps].sort()).toEqual(
      EVERYTHING.filter(
        (name) => name !== "birthday" && name !== "role picker",
      ),
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Role picker refresh failed to start"),
      expect.any(Error),
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("BirthdayJob failed to start"),
      expect.any(Error),
    );
  });
});
