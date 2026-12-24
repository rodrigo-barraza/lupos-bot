// What a started bot does before anything else: it finishes the games and
// returns the holds its last run left. And what a failed command costs.
// The events are taken from the registration the bot makes, and driven here.

import fs from "node:fs";

type Listener = (...values: unknown[]) => Promise<void>;

const recovery = vi.hoisted(() => ({ start: vi.fn() }));
const rolePicker = vi.hoisted(() => ({ refresh: vi.fn() }));
const environment = vi.hoisted(() => ({ UNDER_MAINTENANCE: false }));
const started = vi.hoisted(() => ({ mode: undefined as string | undefined }));
const listeners = vi.hoisted(() => new Map<string, Listener[]>());

const client = {
  user: { id: "1", setPresence: vi.fn() },
  guilds: { cache: new Map() },
  commands: new Map<string, unknown>(),
};
const mongo = {
  db: () => {
    throw new Error("the database is not there yet");
  },
};

vi.mock("#root/botMode.ts", () => ({
  get mode() {
    return started.mode;
  },
}));
vi.mock("#root/config.ts", () => ({ default: environment }));
vi.mock("#root/commands/utility/gold/recovery.ts", () => ({
  startGoldRecovery: recovery.start,
}));
vi.mock("#root/services/discord/RolePicker.ts", () => ({
  generateRolesEmbedMessage: rolePicker.refresh,
}));
vi.mock("#root/wrappers/DiscordWrapper.ts", () => ({
  default: {
    createClient: () => client,
    getClient: () => client,
    login: () => {},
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
          const listener = values.at(-1);
          if (method === "getAllGuilds") return new Map();
          if (!method.startsWith("onEvent")) return;
          listeners.set(method, [
            ...(listeners.get(method) ?? []),
            listener as Listener,
          ]);
        },
    },
  ),
}));
for (const job of [
  "scheduled/PermanentTimeOutJob",
  "scheduled/RemindersJob",
  "scheduled/CountdownIconJob",
]) {
  vi.doMock(`#root/jobs/${job}.ts`, () => ({ default: { startJob() {} } }));
}
vi.mock("#root/services/discord/ArchiveCatchUp.ts", () => ({
  default: { prepare: async () => {}, start: async () => {} },
}));
vi.mock("#root/services/discord/LaughOnlyAutoMod.ts", () => ({
  default: { start() {}, onExecution() {} },
}));
vi.mock("#root/commands/utility/gold/activityGold.ts", () => ({
  default: { startVoiceGoldSweep() {} },
}));

const { default: DiscordService } = await import("../DiscordService.ts");
const argumentsAtStart = process.argv;

/** Starts the bot as `boot.ts <argument>` does, up to its login. */
async function start(...bootArguments: string[]) {
  process.argv = [...argumentsAtStart.slice(0, 2), ...bootArguments];
  vi.resetModules();
  started.mode = (
    await vi.importActual<typeof import("#root/botMode.ts")>("#root/botMode.ts")
  ).mode;
  await DiscordService.initializeBotLupos();
}

/** Discord says that the bot is in. */
async function logIn() {
  for (const listener of listeners.get("onEventClientReady") ?? []) {
    await listener(client, { mongo, localMongo: mongo }).catch(() => {});
  }
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  // No command is loaded: each test brings its own.
  vi.spyOn(fs, "readdirSync").mockReturnValue([]);
  listeners.clear();
  recovery.start.mockClear();
  rolePicker.refresh.mockReset().mockResolvedValue(undefined);
  environment.UNDER_MAINTENANCE = false;
});

afterEach(() => {
  process.argv = argumentsAtStart;
  vi.restoreAllMocks();
});

describe("what a restart left behind", () => {
  it.each([[], ["mode=default"], ["mode=services"]])(
    "is finished by the process that answers clicks (boot.ts %s)",
    async (...bootArguments) => {
      await start(...bootArguments);
      await logIn();
      expect(listeners.has("onEventInteractionCreate")).toBe(true);
      expect(recovery.start).toHaveBeenCalledExactlyOnceWith(client);
    },
  );

  it("is left alone by the process that only reads messages", async () => {
    await start("mode=messages");
    await logIn();
    expect(listeners.has("onEventInteractionCreate")).toBe(false);
    expect(recovery.start).not.toHaveBeenCalled();
  });

  it("is finished although the role picker cannot be refreshed", async () => {
    rolePicker.refresh.mockRejectedValue(new Error("Missing Access"));
    await start();
    await logIn();
    expect(rolePicker.refresh).toHaveBeenCalledOnce();
    expect(recovery.start).toHaveBeenCalledOnce();
  });

  it("is finished under maintenance too, while the games stay open", async () => {
    environment.UNDER_MAINTENANCE = true;
    await start();
    await logIn();
    expect(rolePicker.refresh).not.toHaveBeenCalled();
    expect(recovery.start).toHaveBeenCalledOnce();
  });
});

describe("a command that fails half-way", () => {
  it("keeps its cooldown, as nobody knows what it had done", async () => {
    await start();
    const execute = vi.fn().mockRejectedValue(new Error("Mongo went away"));
    client.commands = new Map([["shock", { cooldownSeconds: 300, execute }]]);
    const reply = vi.fn().mockResolvedValue(undefined);
    const use = {
      commandName: "shock",
      user: { id: "2", username: "member" },
      isButton: () => false,
      isStringSelectMenu: () => false,
      isChatInputCommand: () => true,
      isMessageContextMenuCommand: () => false,
      reply,
    };
    const [onInteraction] = listeners.get("onEventInteractionCreate")!;
    await onInteraction(client, mongo, use);
    await onInteraction(client, mongo, use);
    expect(execute).toHaveBeenCalledOnce();
    expect(reply).toHaveBeenLastCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("Slow down"),
      }),
    );
  });
});
