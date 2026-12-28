// What each process mode listens to and starts: the order the listeners are
// registered in, the commands that are loaded, and the work a ready bot does.

import fs from "node:fs";

type Ready = (client: unknown, connections: unknown) => Promise<void>;

const started = vi.hoisted(() => ({ mode: undefined as string | undefined }));
const settings = vi.hoisted(() => ({}) as Record<string, unknown>);
const seen = vi.hoisted(() => ({
  registered: [] as [string, unknown[]][],
  jobs: [] as string[],
  countdowns: [] as Record<string, unknown>[],
  activityRoles: undefined as unknown,
  onReady: undefined as Ready | undefined,
}));
const job = vi.hoisted(() => (name: string) => () => {
  seen.jobs.push(name);
});

const client = vi.hoisted(() => ({
  user: { id: "1", setPresence: vi.fn() },
  guilds: { cache: new Map<string, unknown>() },
  commands: undefined as Map<string, unknown> | undefined,
}));
const mongo = vi.hoisted(() => ({ db: () => ({}) }));

vi.mock("#root/botMode.ts", () => ({
  get mode() {
    return started.mode;
  },
}));
vi.mock("#root/config.ts", () => ({ default: settings }));
vi.mock("#root/wrappers/DiscordWrapper.ts", () => ({
  default: {
    createClient: () => client,
    getClient: () => client,
    login: job("login"),
  },
  isMessageContentWithheld: () => false,
}));
vi.mock("#root/services/MongoService.ts", () => ({
  default: { createClient: async () => mongo, getClient: () => mongo },
}));
vi.mock("#root/services/BotSettingsService.ts", () => ({
  default: { initialize: async () => {}, get: () => [] },
}));
vi.mock("#root/services/DiscordUtilityService.ts", () => ({
  default: new Proxy(
    {},
    {
      get:
        (_, method: string) =>
        (...values: unknown[]) => {
          if (method === "getAllGuilds") return new Map();
          if (!method.startsWith("onEvent")) return;
          if (method === "onEventClientReady") {
            seen.onReady = values.at(-1) as Ready;
            return;
          }
          seen.registered.push([method, values.slice(1)]);
        },
    },
  ),
}));
vi.mock("#root/services/discord/DatabaseIndexes.ts", () => ({
  ensureBotIndexes: job("indexes"),
}));
vi.mock("#root/services/discord/ArchiveCatchUp.ts", () => ({
  default: { prepare: async () => {}, start: job("archive") },
}));
vi.mock("#root/services/discord/RolePicker.ts", () => ({
  generateRolesEmbedMessage: job("roles"),
}));
vi.mock("#root/services/discord/LaughOnlyAutoMod.ts", () => ({
  default: { start: job("laughs"), onExecution() {} },
}));
vi.mock("#root/services/discord/ModerationSweeps.ts", () => ({
  luposOnReadyDeleteNewAccounts: job("account sweep"),
  revokeRoleFromAllMembers: job("role revoke"),
}));
vi.mock("#root/commands/utility/gold/recovery.ts", () => ({
  startGoldRecovery: job("gold recovery"),
}));
vi.mock("#root/commands/utility/gold/activityGold.ts", () => ({
  default: { startVoiceGoldSweep: job("voice gold") },
}));
vi.mock("#root/jobs/scheduled/BirthdayJob.ts", () => ({
  default: { startJob: job("birthday") },
}));
vi.mock("#root/jobs/scheduled/RemindersJob.ts", () => ({
  default: { startJob: job("reminders") },
}));
vi.mock("#root/jobs/event-driven/ReactJob.ts", () => ({
  default: { startJob: job("react") },
}));
vi.mock("#root/jobs/scheduled/PermanentTimeOutJob.ts", () => ({
  default: { startJob: job("time out") },
}));
vi.mock("#root/jobs/scheduled/ActivityRoleAssignmentJob.ts", () => ({
  default: {
    startJob: (roles: unknown) => {
      seen.jobs.push("activity roles");
      seen.activityRoles = roles;
    },
  },
}));
vi.mock("#root/jobs/scheduled/CountdownIconJob.ts", () => ({
  default: {
    startJob: (countdown: Record<string, unknown>) => {
      seen.countdowns.push(countdown);
    },
  },
}));

const { default: DiscordService } = await import("../DiscordService.ts");
const { default: ChannelSessionCache } =
  await import("../discord/ChannelSessionCache.ts");

async function start(mode?: string) {
  started.mode = mode;
  await DiscordService.initializeBotLupos();
}

async function becomeReady() {
  seen.jobs.length = 0;
  await seen.onReady?.(client, { mongo });
  await vi.dynamicImportSettled();
}

const methods = () => seen.registered.map(([method]) => method);

beforeEach(() => {
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  vi.spyOn(fs, "readdirSync").mockReturnValue([]);
  for (const key of Object.keys(settings)) delete settings[key];
  seen.registered.length = 0;
  seen.jobs.length = 0;
  seen.countdowns.length = 0;
  client.guilds.cache.clear();
});

afterEach(() => vi.restoreAllMocks());

describe("the listeners of a mode, in order", () => {
  const archive = [
    "onEventMessageCreate",
    "onEventMessageUpdate",
    "onEventMessageCreate",
  ];
  const guild = [
    "onEventGuildMemberAdd",
    "onEventGuildMemberUpdate",
    "onEventChannelCreate",
    "onEventAutoModerationActionExecution",
  ];
  const messages = [
    "onEventMessageCreate",
    "onEventMessageUpdate",
    "onEventMessageDeleteForget",
  ];
  const interactions = [
    "onEventsOf",
    "onEventsOf",
    "onEventInteractionCreate",
    "onEventMessageDelete",
    "onEventPresenceUpdate",
    "onEventGuildMemberRemove",
    "onEventVoiceStateUpdate",
  ];

  it.each([
    [undefined, [...archive, ...guild, ...messages, ...interactions]],
    ["services", [...archive, ...guild, ...interactions]],
    ["messages", messages],
    ["unknown", [...archive, ...guild, ...messages, ...interactions]],
  ])("mode %s", async (mode, expected) => {
    await start(mode);
    expect(methods()).toEqual(expected);
  });

  it("hands each listener the database it works with", async () => {
    await start("services");
    const both = { mongo, localMongo: mongo };
    const [create, update, gold, join] = seen.registered;
    expect([create[1][0], update[1][0], gold[1][0]]).toEqual([
      both,
      both,
      both,
    ]);
    expect(join[1][0]).toBe(mongo);
    const channel = seen.registered.find(
      ([method]) => method === "onEventChannelCreate",
    );
    expect(channel?.[1]).toEqual([expect.any(Function)]);
  });
});

describe("the commands", () => {
  it("come from the folders of src/commands, and only from their sources", async () => {
    vi.mocked(fs.readdirSync).mockImplementation(((folder: string) => {
      if (folder.endsWith("src/commands")) {
        return [
          { name: "context", isDirectory: () => true },
          { name: "types.ts", isDirectory: () => false },
        ];
      }
      expect(folder).toMatch(/src\/commands\/context$/);
      return ["showLupos.ts", "showLupos.d.ts", "notes.md"];
    }) as never);
    await start("messages");
    expect([...client.commands!.keys()]).toEqual(["Show Lupos"]);
    expect(seen.jobs).toEqual(["login"]);
  });
});

describe("a ready bot", () => {
  const always = [
    "indexes",
    "gold recovery",
    "archive",
    "roles",
    "time out",
    "laughs",
    "voice gold",
    "reminders",
  ];

  it("starts what one process does for all, without the sweeps", async () => {
    await start("services");
    await becomeReady();
    expect(seen.jobs).toEqual(always);
    expect(console.log).toHaveBeenCalledWith(
      "⏭️ [luposOnReady] Boot account sweep skipped — set ENABLE_BOOT_ACCOUNT_SWEEP=true to enable.",
    );
    expect(console.log).toHaveBeenCalledWith(
      "⏭️ [luposOnReady] Boot role revoke skipped — set ENABLE_BOOT_ROLE_REVOKE=true to enable.",
    );
  });

  it("starts each configured job in its place", async () => {
    Object.assign(settings, {
      ENABLE_BOOT_ACCOUNT_SWEEP: true,
      ENABLE_BOOT_ROLE_REVOKE: true,
      ROLE_ID_BIRTHDAY_MONTH: "2",
      EMOJI_ID_FLAG: "3",
      ROLE_ID_FLAG: "4",
      CHANNEL_ID_POLITICS: "5",
      ROLE_ID_YAPPER: "6",
      ROLE_ID_REACTOR: "7",
    });
    await start();
    await becomeReady();
    expect(seen.jobs).toEqual([
      "indexes",
      "gold recovery",
      "archive",
      "roles",
      "account sweep",
      "role revoke",
      "birthday",
      "react",
      "time out",
      "laughs",
      "voice gold",
      "activity roles",
      "reminders",
    ]);
    expect(seen.activityRoles).toEqual({
      client,
      mongo,
      primaryChannelId: "5",
      roleIdYapper: "6",
      roleIdReactor: "7",
      periodMinutes: 60,
      intervalMinutes: 1,
    });
  });

  it("only takes its name back in the process that reads messages", async () => {
    const setNickname = vi.fn();
    settings.GUILD_ID_GROBBULUS = "8";
    client.guilds.cache.set("8", {
      name: "Grobbulus",
      members: { fetch: async () => ({ setNickname }) },
    });
    await start("messages");
    await becomeReady();
    expect(setNickname).toHaveBeenCalledExactlyOnceWith("Lupos");
    expect(seen.jobs).toEqual(["indexes"]);
  });

  it("says that it is under maintenance and starts nothing else", async () => {
    settings.UNDER_MAINTENANCE = true;
    await start("services");
    await becomeReady();
    expect(client.user.setPresence).toHaveBeenCalledExactlyOnceWith({
      activities: [{ name: "🚧 Under maintenance 🚧", type: 4 }],
      status: "idle",
    });
    expect(seen.jobs).toEqual(["indexes", "gold recovery"]);
  });

  it.each([undefined, "services", "messages"])(
    "counts down on the icon of every guild with a date (mode %s)",
    async (mode) => {
      Object.assign(settings, {
        GUILD_ID_PRIMARY: "9",
        COUNTDOWN_ICON_TARGET_DATE: "2027-01-02",
        GUILD_ID_CLOCK_CREW: "10",
      });
      await start(mode);
      await becomeReady();
      expect(seen.countdowns).toEqual([
        expect.objectContaining({
          client,
          guildId: "9",
          baseIconFilename: "base-icon.gif",
          baseIconFallbackUrl: expect.stringContaining("whitemane-icon"),
        }),
      ]);
    },
  );
});

describe("an update of a message", () => {
  const update = (extra: object = {}) => ({
    id: "m1",
    channel: { id: "c1" },
    partial: false,
    pinned: false,
    editedTimestamp: null,
    mentions: { has: () => false },
    content: "hello",
    ...extra,
  });

  it("drops the frozen session for an edit, and keeps it for a pin", async () => {
    await start("messages");
    const [, values] = seen.registered.find(
      ([method]) => method === "onEventMessageUpdate",
    )!;
    const onUpdate = values.at(-1) as (...args: unknown[]) => Promise<void>;
    const drop = vi.spyOn(ChannelSessionCache, "invalidateIfContains");

    await onUpdate(client, {}, update(), update({ pinned: true }));
    expect(drop).not.toHaveBeenCalled();

    await onUpdate(client, {}, update(), update({ editedTimestamp: 5 }));
    expect(drop).toHaveBeenCalledWith("c1", "m1");
  });
});
