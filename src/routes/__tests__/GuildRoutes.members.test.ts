// ============================================================
// GuildRoutes.members.test.ts — the member list, a profile, the jobs
// ============================================================
// The real router on a real Express app: the bodies are what the
// dashboard and tools-service read.
// ============================================================

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import express from "express";
import type { Response } from "express";
import { existsSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Collection, GatewayIntentBits, IntentsBitField } from "discord.js";

let getClient: () => unknown = () => null;
const { fetchAndSaveAllServerMessages, backfillMediaArchive, mongo } =
  vi.hoisted(() => ({
    fetchAndSaveAllServerMessages: vi.fn(),
    backfillMediaArchive: vi.fn(),
    mongo: {},
  }));

vi.mock("#root/wrappers/DiscordWrapper.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  default: { getClient: () => getClient() },
}));
vi.mock("#root/config.ts", () => ({
  default: { GUILD_ID_CLOCK_CREW: "1", GUILD_ID_PRIMARY: "2" },
}));
vi.mock("#root/services/MongoService.ts", () => ({
  default: { getDb: () => mongo, getClient: () => mongo },
}));
vi.mock("#root/services/DiscordUtilityService.ts", async (importOriginal) => {
  const { default: original } =
    await importOriginal<
      typeof import("#root/services/DiscordUtilityService.ts")
    >();
  return {
    default: {
      ...original,
      fetchAndSaveAllServerMessages,
      backfillMediaArchive,
    },
  };
});
vi.mock("#root/services/DmCampaignService.ts", () => ({ default: {} }));
vi.mock("#root/services/PrismService.ts", () => ({ default: {} }));

const { default: guildRoutes } = await import("#root/routes/GuildRoutes.ts");

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/", guildRoutes);
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://localhost:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function call(path: string, body?: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json() };
}

interface FakeRole {
  id: string;
  name: string;
  position: number;
  hoist?: boolean;
  hexColor?: string;
  colors?: Record<string, number | null>;
  iconURL?: () => string | null;
}

const EVERYONE: FakeRole = { id: "1", name: "@everyone", position: 0 };
const WOLVES: FakeRole = {
  id: "31",
  name: "Wolves",
  position: 5,
  hoist: true,
  hexColor: "#ff0000",
  colors: { primaryColor: 0xff0000, secondaryColor: 0xff, tertiaryColor: null },
  iconURL: () => "https://cdn.test/wolves",
};
const CATS: FakeRole = {
  id: "32",
  name: "Cats",
  position: 9,
  hoist: true,
  hexColor: "#000000",
};
const READERS: FakeRole = { id: "33", name: "Readers", position: 7 };
const WRITERS: FakeRole = { id: "34", name: "Writers", position: 3 };

function makeMember(
  id: string,
  displayName: string,
  roles: FakeRole[],
  extra: { bot?: boolean; flags?: number; presence?: object | null } = {},
) {
  return {
    id,
    displayName,
    displayHexColor: "#000000",
    user: {
      id,
      username: `user-${id}`,
      bot: extra.bot ?? false,
      defaultAvatarURL: "https://cdn.test/default",
      flags: { bitfield: extra.flags ?? 0 },
    },
    presence:
      extra.presence === undefined ? { status: "online" } : extra.presence,
    roles: {
      cache: new Collection(roles.map((role) => [role.id, role])),
      color: roles.find((role) => role.colors) ?? null,
    },
  };
}

type FakeMember = ReturnType<typeof makeMember>;

/** A bot in one server, whose member list is asked for under its id. */
function serve(guildId: string, members: unknown[]) {
  const client = {
    isReady: () => true,
    options: {
      intents: new IntentsBitField([
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildPresences,
      ]),
    },
    users: { cache: new Map<string, unknown>(), fetch: vi.fn() },
    guilds: { cache: new Collection<string, unknown>() },
  };
  const guild = {
    id: guildId,
    name: "Den",
    memberCount: 40,
    client,
    channels: { cache: new Collection() },
    members: {
      cache: new Collection(
        (members as FakeMember[]).map((member) => [member.id, member]),
      ),
      fetch: vi.fn(),
    },
  };
  client.guilds.cache.set(guildId, guild);
  getClient = () => client;
  return { client, guild };
}

const plain = (id: string, displayName: string) => ({
  id,
  displayName,
  username: `user-${id}`,
  avatarUrl: "https://cdn.test/default",
  status: "online",
  activity: null,
  isBot: false,
  roleColor: null,
});

const tagOf = (role: FakeRole) => ({
  name: role.name,
  color: role === WOLVES ? "#ff0000" : null,
  iconUrl: role === WOLVES ? "https://cdn.test/wolves" : null,
});

describe("GET /guild/members", () => {
  it("groups people under their highest hoisted role, names in order", async () => {
    const everyone = { ...EVERYONE, id: "100", hoist: true };
    serve("100", [
      makeMember("7", "Zoe", [everyone, WOLVES, READERS]),
      makeMember("8", "Ann", [WRITERS, WOLVES]),
      makeMember("9", "Tom", [WOLVES, CATS]),
      makeMember("10", "Eve", [READERS]),
      makeMember("11", "Bob", [everyone]),
      makeMember("12", "Gone", [WOLVES], { presence: { status: "offline" } }),
      makeMember("13", "Unseen", [], { presence: null }),
      makeMember("14", "Robot", [], { bot: true, presence: null }),
      makeMember("15", "Droid", [], { bot: true }),
    ]);
    const { status, body } = await call("/guild/members?guildId=100");
    expect(status).toBe(200);
    const inRed = (id: string, name: string, ...tags: FakeRole[]) => ({
      ...plain(id, name),
      roleColors: { primary: "#ff0000", secondary: "#0000ff", tertiary: null },
      roleTags: tags.map(tagOf),
    });
    expect(body).toEqual({
      guildId: "100",
      guildName: "Den",
      totalOnline: 7,
      totalMembers: 40,
      roles: [
        {
          id: "32",
          name: "Cats",
          color: null,
          position: 9,
          members: [inRed("9", "Tom", CATS, WOLVES)],
        },
        {
          id: "31",
          name: "Wolves",
          color: "#ff0000",
          position: 5,
          members: [
            inRed("8", "Ann", WOLVES, WRITERS),
            inRed("7", "Zoe", READERS, WOLVES),
          ],
        },
        {
          id: "online",
          name: "Online",
          color: null,
          position: -1,
          members: [
            plain("11", "Bob"),
            { ...plain("10", "Eve"), roleTags: [tagOf(READERS)] },
          ],
        },
      ],
      bots: [
        { ...plain("15", "Droid"), isBot: true },
        { ...plain("14", "Robot"), isBot: true },
      ],
      presenceAvailable: true,
    });
  });

  it("shows a game over a custom status, badges, and a one-colour role plainly", async () => {
    const custom = { type: 4, name: "Custom Status", state: "napping" };
    const game = { type: 0, name: "Warcraft" };
    const oneColour = { primaryColor: 0xff, secondaryColor: null };
    serve("101", [
      makeMember("7", "Ann", [], {
        flags: 1 | 64 | 4194304,
        presence: { status: "idle", activities: [custom, game] },
      }),
      {
        ...makeMember("8", "Ben", [{ ...WRITERS, colors: oneColour }], {
          presence: { status: "dnd", activities: [custom] },
        }),
        displayHexColor: "#0000ff",
      },
    ]);
    const { body } = await call("/guild/members?guildId=101");
    expect(body.roles[0].members).toEqual([
      {
        ...plain("7", "Ann"),
        status: "idle",
        activity: "Warcraft",
        badges: ["staff", "hypesquad_bravery", "active_developer"],
      },
      {
        ...plain("8", "Ben"),
        status: "dnd",
        activity: "napping",
        roleColor: "#0000ff",
        roleTags: [tagOf(WRITERS)],
      },
    ]);
  });

  it("lists a member whose roles cannot be read, and skips a broken one", async () => {
    const unreadable = (what: string) => ({
      get: () => {
        throw new Error(`no ${what}`);
      },
    });
    const roleless = makeMember("7", "Ann", []);
    Object.defineProperties(roleless.roles, {
      cache: unreadable("roles"),
      color: unreadable("colour"),
    });
    const broken = makeMember("8", "Ben", []);
    Object.defineProperty(broken, "displayName", unreadable("name"));
    serve("102", [roleless, broken]);
    const { body } = await call("/guild/members?guildId=102");
    expect(body.totalOnline).toBe(2);
    expect(body.roles[0].members).toEqual([plain("7", "Ann")]);
    expect(console.warn).toHaveBeenCalledWith(
      "[guild/members] Skipping member 8: no name",
    );
  });

  it("answers from memory for a minute, then stale once while it refreshes", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
    const names = async () =>
      (await call("/guild/members?guildId=103")).body.roles[0].members.map(
        (member: { displayName: string }) => member.displayName,
      );
    const { guild } = serve("103", [makeMember("7", "Ann", [])]);
    expect(await names()).toEqual(["Ann"]);
    guild.members.cache.set("8", makeMember("8", "Ben", []));
    expect(await names()).toEqual(["Ann"]);
    vi.setSystemTime(1_000_000 + 60_000);
    expect(await names()).toEqual(["Ann"]);
    expect(await names()).toEqual(["Ann", "Ben"]);
  });

  it("404s a server the bot is not in", async () => {
    serve("104", []);
    expect((await call("/guild/members?guildId=999")).status).toBe(404);
  });
});

describe("GET /guild/user-profile", () => {
  const user = {
    id: "7",
    username: "ann",
    globalName: "Ann",
    accentColor: 0xabc,
    bot: false,
    createdAt: new Date("2020-01-02T03:04:05Z"),
    displayAvatarURL: ({ size }: { size: number }) =>
      `https://cdn.test/${size}`,
    bannerURL: () => null,
  };
  const path = "/guild/user-profile?guildId=1&userId=7";

  it("describes a member: standing, roles, presence, time-out", async () => {
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date("2026-01-01T00:00:00Z"),
    });
    const { client } = serve("1", [
      {
        ...makeMember("7", "Annie", [EVERYONE, WOLVES], {
          presence: {
            status: "online",
            clientStatus: { desktop: "online", mobile: "idle" },
            activities: [
              { type: 4, name: "Custom Status", state: "napping" },
              { type: 0, name: "Warcraft", state: "in a raid" },
              { type: 2, name: "Spotify", state: null },
            ],
          },
        }),
        nickname: "Annie",
        displayHexColor: "#00ff00",
        kickable: true,
        joinedTimestamp: Date.parse("2021-01-01T00:00:00Z"),
        premiumSinceTimestamp: null,
        communicationDisabledUntilTimestamp: Date.parse("2026-01-02T00:00:00Z"),
        permissions: {
          has: (name: string) => ["KickMembers", "ManageRoles"].includes(name),
        },
        roles: {
          cache: new Collection([
            ["1", EVERYONE],
            ["31", WOLVES],
          ]),
          highest: WOLVES,
        },
        displayAvatarURL: ({ size }: { size: number }) =>
          `https://cdn.test/member/${size}`,
        voice: { channel: null },
      },
    ]);
    client.users.cache.set("7", user);
    const { status, body } = await call(path);
    expect(status).toBe(200);
    expect(body).toEqual({
      id: "7",
      username: "ann",
      displayName: "Ann",
      nickname: "Annie",
      globalName: "Ann",
      avatarUrl: "https://cdn.test/member/512",
      bannerUrl: null,
      profileColor: "#000ABC",
      presenceAvailable: true,
      status: "online",
      activePlatforms: ["desktop", "mobile"],
      customStatus: "napping",
      activities: ["Playing Warcraft: (in a raid)", "Listening to Spotify"],
      accountCreatedAt: "2020-01-02T03:04:05.000Z",
      joinedAt: "2021-01-01T00:00:00.000Z",
      boostingSince: null,
      administrator: false,
      moderationPermissions: ["KickMembers", "ManageRoles"],
      kickable: true,
      manageable: false,
      roles: ["Wolves"],
      highestRole: "Wolves",
      displayColor: "#00ff00",
      voiceState: null,
      timedOutUntil: "2026-01-02T00:00:00.000Z",
      isBot: false,
    });
  });

  it("describes someone who is not in the server", async () => {
    const { client, guild } = serve("1", []);
    guild.members.fetch.mockRejectedValue(new Error("Unknown Member"));
    client.users.fetch.mockResolvedValue({ ...user, accentColor: null });
    expect((await call(path)).body).toMatchObject({
      nickname: null,
      avatarUrl: "https://cdn.test/512",
      profileColor: null,
      status: "offline",
      activePlatforms: [],
      customStatus: null,
      activities: [],
      joinedAt: null,
      administrator: false,
      moderationPermissions: [],
      roles: [],
      highestRole: null,
      displayColor: null,
      voiceState: null,
      timedOutUntil: null,
    });
  });

  it("refuses no user, an unknown server and an unknown user", async () => {
    const { client, guild } = serve("1", []);
    guild.members.fetch.mockRejectedValue(new Error("Unknown Member"));
    client.users.fetch.mockRejectedValue(new Error("Unknown User"));
    expect(await call(path)).toEqual({
      status: 404,
      body: { error: "User not found" },
    });
    expect((await call("/guild/user-profile?guildId=1")).status).toBe(400);
    expect(
      (await call("/guild/user-profile?guildId=999&userId=7")).status,
    ).toBe(404);
  });
});

describe("GET /bot/avatar/:key", () => {
  beforeEach(() => void serve("1", []));

  it("serves a portrait of the mood set, cached for a day", async () => {
    // Express refuses a path with a dot folder in it, such as a worktree's:
    // what it is told to send is read instead.
    const sendFile = vi
      .spyOn(express.response, "sendFile")
      .mockImplementation(function (this: Response) {
        this.json({});
      });
    await call("/bot/avatar/mood-anger");
    const [file, options] = sendFile.mock.calls[0];
    expect(file).toMatch(/\/images\/mood-set\/mood-anger\.png$/);
    expect(existsSync(file)).toBe(true);
    expect(options).toEqual({
      headers: { "Cache-Control": "public, max-age=86400, immutable" },
    });
  });

  it("404s a key it does not know", async () => {
    expect(await call("/bot/avatar/..%2Fpackage")).toEqual({
      status: 404,
      body: { error: "Unknown avatar key" },
    });
  });
});

describe("the background jobs", () => {
  beforeEach(() => void serve("1", []));

  it("a rescrape answers at once and is followed by its id", async () => {
    let finish = (_result: unknown) => {};
    fetchAndSaveAllServerMessages.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { body: job } = await call("/guild/rescrape", {
      channelIds: ["20"],
      forceUpdate: true,
    });
    expect(job).toMatchObject({
      type: "rescrape",
      status: "running",
      guildId: "1",
      channelIds: ["20"],
      dateLimit: "2025-01-01",
      result: null,
      message: "Rescraping 1 channel(s) in the background (force update)",
      statusUrl: `/guild/rescrape/status?jobId=${job.id}`,
    });
    expect(fetchAndSaveAllServerMessages).toHaveBeenCalledWith(
      getClient(),
      mongo,
      "1",
      {
        channelIds: ["20"],
        dateLimit: "2025-01-01",
        autoResume: false,
        forceUpdate: true,
      },
    );
    finish({ saved: 3 });
    expect((await call(job.statusUrl)).body).toMatchObject({
      status: "completed",
      result: { saved: 3 },
    });
  });

  it("a failed backfill says why; each kind lists only its own", async () => {
    backfillMediaArchive.mockRejectedValue(new Error("no bucket"));
    const { body: job } = await call("/guild/backfill-media", { guildId: "1" });
    expect(job).toMatchObject({
      type: "backfill-media",
      channelId: "all",
      message: "Media backfill started (forceRetry: false)",
    });
    expect((await call(job.statusUrl)).body).toMatchObject({
      status: "failed",
      error: "no bucket",
    });
    for (const kind of ["rescrape", "backfill-media"]) {
      const { body } = await call(`/guild/${kind}/status`);
      expect(body.jobs).toHaveLength(1);
      expect(body.jobs[0].type).toBe(kind);
      expect((await call(`/guild/${kind}/status?jobId=x`)).status).toBe(404);
    }
  });

  it("a backfill asked for with nothing takes the defaults", async () => {
    backfillMediaArchive.mockResolvedValue({ processed: 0 });
    const response = await fetch(`${baseUrl}/guild/backfill-media`, {
      method: "POST",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      channelId: "all",
      forceRetry: false,
    });
  });

  it.each([
    [{ channelIds: [] }, 400],
    [{ channelIds: [7] }, 400],
    [{ dateLimit: "soon" }, 400],
    [{ forceUpdate: "yes" }, 400],
    [{ guildId: "999" }, 404],
  ])("refuses to rescrape %j", async (body, status) => {
    expect((await call("/guild/rescrape", body)).status).toBe(status);
  });
});
