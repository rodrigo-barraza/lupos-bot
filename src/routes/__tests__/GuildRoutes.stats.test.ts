// ============================================================
// GuildRoutes.stats.test.ts — the numbers the API and dashboard show
// ============================================================
// The real router on a real Express app. The archive hands back canned
// rows per collection and records what it was asked for.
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
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  ChannelType,
  Collection,
  GatewayIntentBits,
  IntentsBitField,
} from "discord.js";
import {
  BOT_ID,
  GUILD_ID,
  ReadMessageHistory,
  REQUESTER_ID,
  ViewChannel,
  makeChannel,
  makeGuild,
  makeMember,
} from "#root/services/__tests__/support/fakeDiscord.ts";
import { positiveWholeNumber } from "../queryNumbers.ts";

type Row = Record<string, unknown>;

const rows: Record<string, Row[]> = {};
const queries: { collection: string; match: Row }[] = [];
const counts = { archived: 0, deleted: 0, unmarked: 0 };
const db = {
  collection: (collection: string) => ({
    createIndex: async () => "",
    aggregate: (pipeline: Row[]) => {
      queries.push({ collection, match: pipeline[0].$match as Row });
      const since = rows[collection]?.[0]?.startsSince;
      const found = since ? [{ since }] : (rows[collection] ?? []);
      return { toArray: async () => found };
    },
    find: (match: Row) => {
      queries.push({ collection, match });
      const found = rows[collection] ?? [];
      const cursor = {
        sort: () => cursor,
        limit: () => cursor,
        toArray: async () => found,
        async *[Symbol.asyncIterator]() {
          yield* found;
        },
      };
      return cursor;
    },
    estimatedDocumentCount: async () => counts.archived,
    countDocuments: async (match: Row) =>
      match.isDeleted === true ? counts.deleted : counts.archived,
  }),
};

let getClient: () => unknown = () => null;

vi.mock("#root/wrappers/DiscordWrapper.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  default: { getClient: () => getClient() },
}));
vi.mock("#root/config.ts", () => ({
  default: { GUILD_ID_PRIMARY: "100000000000000001" },
}));
vi.mock("#root/services/MongoService.ts", () => ({
  default: { getDb: () => db, getClient: () => ({ db: () => db }) },
}));
vi.mock("#root/services/discord/DeletedThreads.ts", () => ({
  // Fails with the database, as the real ones do.
  readDeletedThreadIds: async () => (db.collection("DeletedThreads"), []),
  countUnmarkedMessages: async () => counts.unmarked,
}));
vi.mock("#root/services/DmCampaignService.ts", () => ({ default: {} }));
vi.mock("#root/services/PrismService.ts", () => ({
  default: { getSomaticSnapshot: async () => null },
}));

const { default: guildRoutes } = await import("#root/routes/GuildRoutes.ts");

const PUBLIC_ID = "210000000000000001";
const STAFF_ID = "210000000000000002";
const VOICE_ID = "210000000000000003";
const STAFF_VOICE_ID = "210000000000000004";
const GUILD_QUERY = `guildId=${GUILD_ID}`;
const AS_REQUESTER = `requesterUserId=${REQUESTER_ID}`;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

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
  for (const collection of Object.keys(rows)) delete rows[collection];
  queries.length = 0;
  Object.assign(counts, { archived: 0, deleted: 0, unmarked: 0 });
  getClient = () => makeBot();
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const READ = [ViewChannel, ReadMessageHistory];

/** A guild with a public and a staff channel, of text and of voice. */
function makeServer() {
  const speaker = Object.assign(makeMember({ id: "7", username: "ben" }), {
    displayName: "Ben",
    voice: {},
  });
  const make = (id: string, name: string, type: ChannelType) =>
    Object.assign(
      makeChannel({
        id,
        name,
        type,
        grants: { [REQUESTER_ID]: name.startsWith("staff") ? [] : READ },
      }),
      { position: 0, members: new Collection([["7", speaker]]) },
    );
  const channels = [
    make(PUBLIC_ID, "general", ChannelType.GuildText),
    make(STAFF_ID, "staff", ChannelType.GuildText),
    make(VOICE_ID, "lounge", ChannelType.GuildVoice),
    make(STAFF_VOICE_ID, "staff-room", ChannelType.GuildVoice),
  ];
  const requester = Object.assign(makeMember({ id: REQUESTER_ID }), {
    joinedTimestamp: Date.now() - 10 * DAY,
  });
  const guild = makeGuild({ members: [requester] });
  const image = vi.fn(({ size }: { size: number }) => {
    // discord.js refuses a size that is no power of two.
    if (!Number.isInteger(Math.log2(size))) throw new RangeError("size");
    return `https://cdn.test/${size}`;
  });
  return Object.assign(guild, {
    channels: {
      ...guild.channels,
      cache: new Collection(channels.map((c) => [c.id, c])),
    },
    createdTimestamp: Date.now() - 100 * DAY,
    memberCount: 42,
    iconURL: image,
    bannerURL: image,
    splashURL: image,
    emojis: {
      cache: new Collection([
        ["5", { id: "5", name: "pog", animated: false, imageURL: image }],
      ]),
    },
  });
}

function makeBot(intents: number[] = [GatewayIntentBits.Guilds]) {
  return {
    isReady: () => true,
    user: { id: BOT_ID },
    uptime: 0,
    options: { intents: new IntentsBitField(intents) },
    guilds: { cache: new Collection([[GUILD_ID, makeServer()]]) },
  };
}

async function get(path: string) {
  const response = await fetch(`${baseUrl}${path}`);
  return {
    status: response.status,
    body: await response.json(),
  };
}

const namesOf = (list: { name: string }[]) => list.map(({ name }) => name);

describe("while the bot is starting", () => {
  it.each(["/guild/channels", "/bot/stats", `/gold/balance?userId=7`])(
    "%s answers 503, not 500",
    async (path) => {
      getClient = () => {
        throw new Error("Client with name lupos not found");
      };
      expect(await get(path)).toEqual({
        status: 503,
        body: { error: "Discord client is not ready yet" },
      });
      getClient = () => ({ ...makeBot(), isReady: () => false });
      expect((await get(path)).status).toBe(503);
    },
  );
});

describe("what a requester may see, while the database throws", () => {
  beforeEach(() => {
    vi.spyOn(db, "collection").mockImplementation(() => {
      throw new Error("no primary");
    });
  });

  it("/guild/channels lists only channels they can read, with its pictures", async () => {
    const scoped = await get(`/guild/channels?${GUILD_QUERY}&${AS_REQUESTER}`);
    expect(namesOf(scoped.body.channels)).toEqual(["general"]);
    const all = await get(`/guild/channels?${GUILD_QUERY}`);
    expect(namesOf(all.body.channels)).toEqual(["general", "staff"]);
    expect(all.body.guildBanner).toBe("https://cdn.test/512");
  });

  it("/guild/voice-members does not name a room they cannot enter", async () => {
    const path = `/guild/voice-members?${GUILD_QUERY}`;
    const scoped = await get(`${path}&${AS_REQUESTER}`);
    expect(namesOf(scoped.body.channels)).toEqual(["lounge"]);
    expect(namesOf((await get(path)).body.channels)).toEqual([
      "lounge",
      "staff-room",
    ]);
  });

  it("/guild/user-profile does not say which such room a member is in", async () => {
    const bot = makeBot();
    const guild = bot.guilds.cache.get(GUILD_ID)!;
    const user = {
      id: "7",
      username: "ben",
      displayAvatarURL: () => "",
      bannerURL: () => null,
      createdAt: new Date(0),
    };
    const inRoom = (channelId: string) => {
      const channel = Object.assign(guild.channels.cache.get(channelId)!, {
        guild,
      });
      const member = Object.assign(makeMember({ id: "7" }), {
        voice: { channel, selfMute: true },
        roles: { cache: new Collection() },
        displayAvatarURL: () => "",
      });
      guild.members.cache.set("7", member);
    };
    getClient = () => ({ ...bot, users: { cache: new Map([["7", user]]) } });
    const path = `/guild/user-profile?${GUILD_QUERY}&userId=7`;

    inRoom(STAFF_VOICE_ID);
    const hidden = await get(`${path}&${AS_REQUESTER}`);
    expect(hidden.status).toBe(200);
    expect(hidden.body.voiceState).toBeNull();
    expect((await get(path)).body.voiceState.channelName).toBe("staff-room");
    inRoom(VOICE_ID);
    const shown = await get(`${path}&${AS_REQUESTER}`);
    expect(shown.body.voiceState).toMatchObject({
      channelName: "lounge",
      mute: true,
    });
  });
});

it("/guild/emojis lists the emojis", async () => {
  const { body } = await get(`/guild/emojis?${GUILD_QUERY}`);
  expect(body.emojis).toEqual([
    { id: "5", name: "pog", animated: false, url: "https://cdn.test/64" },
  ]);
});

const WORDS = `/guild/word-frequencies?${GUILD_QUERY}&userId=7`;

describe("the period and limit in the query", () => {
  const since = (index = 0) =>
    (queries[index].match.createdTimestamp as { $gte: number }).$gte;

  it.each(["abc", "-5", "0", "1.5", ""])(
    "days=%s means the default, a week",
    async (days) => {
      const { status, body } = await get(
        `/guild/leaderboard?${GUILD_QUERY}&days=${days}`,
      );
      expect(status).toBe(200);
      expect(body.timePeriod).toBe("Last 7 days");
      expect(Math.abs(since() - (Date.now() - 7 * DAY))).toBeLessThan(2 * HOUR);
    },
  );

  it("starts no earlier than the server", async () => {
    await get(`/guild/leaderboard?${GUILD_QUERY}&years=99999`);
    expect(Math.abs(since() - (Date.now() - 100 * DAY))).toBeLessThan(HOUR);
  });

  it("a bad limit is the default, not a cut from the end", async () => {
    rows.Messages = [{ content: "apple banana cherry" }];
    expect((await get(`${WORDS}&limit=-1`)).body.words).toHaveLength(3);
    expect((await get(`${WORDS}&limit=2`)).body.words).toHaveLength(2);
  });

  it("positiveWholeNumber caps what it accepts", () => {
    const limits = { fallback: 7, max: 90 };
    expect(positiveWholeNumber("365", limits)).toBe(90);
    expect(positiveWholeNumber("30", limits)).toBe(30);
    expect(positiveWholeNumber(["1", "2"], limits)).toBe(7);
    expect(positiveWholeNumber(undefined, limits)).toBe(7);
  });
});

describe("the stats routes", () => {
  it("/guild/word-frequencies counts the messages that gave a word", async () => {
    const contents = ["pizza", "https://a.test/pizza", "<@1>", "!play pizza"];
    rows.Messages = contents.map((content) => ({ content }));
    expect((await get(WORDS)).body).toMatchObject({
      totalMessages: 1,
      words: [{ text: "pizza", value: 1 }],
    });
  });

  it("/guild/leaderboard totals what the ranked people wrote", async () => {
    rows.Messages = [
      { _id: "2", username: "ben", count: 9 },
      { _id: "3", username: "cat", count: 1 },
    ];
    const { body } = await get(`/guild/leaderboard?${GUILD_QUERY}&days=7`);
    expect(queries[0].match["author.bot"]).toEqual({ $in: [false, null] });
    expect(body).toMatchObject({ totalMessages: 10, activeUsers: 2 });
  });

  it("/guild/heatmap counts what the member wrote, not Discord's notices", async () => {
    rows.Messages = [
      {
        year: 2026,
        month: 3,
        day: 1,
        block: 41,
        count: 24,
        firstTimestamp: Date.now() - DAY,
      },
    ];
    const { body } = await get(
      `/guild/heatmap?${GUILD_QUERY}&userId=${REQUESTER_ID}`,
    );
    expect(queries).toHaveLength(1);
    expect(queries[0].match).toMatchObject({
      system: { $ne: true },
      isDeleted: { $ne: true },
    });
    expect(body).toMatchObject({
      totalMessages: 24,
      actualDays: 10, // since they joined
      averagePerHour: "0.10",
      mostActiveTimes: "8:30 PM (24)",
      peakActivity: { day: "Tuesday", time: "8:30 PM", count: 24 },
    });

    const week = await get(
      `/guild/heatmap?${GUILD_QUERY}&userId=${REQUESTER_ID}&days=7`,
    );
    expect(week.body.actualDays).toBe(7);
  });

  it("/guild/channel-stats names a thread that left the cache from its messages", async () => {
    const topUser = { id: "7", name: "ben", count: 3 };
    const row = { messageCount: 14, uniqueUsers: 2, topUser };
    rows.Messages = [
      { ...row, _id: PUBLIC_ID, channelName: "old-name" },
      { ...row, _id: "9", channelName: "archived thread" },
      { ...row, _id: "10", channelName: null },
    ];
    const { body } = await get(`/guild/channel-stats?${GUILD_QUERY}&days=7`);
    expect(
      body.channels.map((c: { channelName: string }) => c.channelName),
    ).toEqual(["general", "archived thread", "unknown-channel"]);
    expect(body.channels[0]).toMatchObject({
      messageCount: 14,
      uniqueUsersCount: 2,
      messagesPerDay: 2,
      topUser,
    });
  });
});

describe("/bot/stats", () => {
  it("counts the archive without deleted messages", async () => {
    Object.assign(counts, { archived: 1000, deleted: 60, unmarked: 5 });
    const { body } = await get("/bot/stats");
    expect(body.database).toEqual({ totalMessages: 935, totalUniqueUsers: 42 });
  });

  it("says presence is withheld instead of showing old games", async () => {
    const startsSince = new Date("2026-06-03T10:00:00Z");
    rows.GameActivity = [{ name: "Warcraft", starts: 9, startsSince }];
    expect((await get("/bot/stats")).body).toMatchObject({
      presenceAvailable: false,
      topGames: [],
      topGamesSince: null,
      activeStreamers: [],
    });
    getClient = () =>
      makeBot([GatewayIntentBits.Guilds, GatewayIntentBits.GuildPresences]);
    expect((await get("/bot/stats")).body).toMatchObject({
      presenceAvailable: true,
      topGames: [{ name: "Warcraft", players: 9 }],
      topGamesSince: startsSince.toISOString(),
    });
  });
});

describe("/bot/activity", () => {
  it.each([
    ["first", "2026-11-01T08:30:00Z", "2026-11-01T08:00:00"],
    ["second", "2026-11-01T09:30:00Z", "2026-11-01T09:00:00"],
  ])(
    "ends with the current hour, the %s 1 a.m. when the clocks go back",
    async (_which, now, hour) => {
      vi.stubEnv("TZ", "America/Los_Angeles");
      vi.useFakeTimers({ toFake: ["Date"], now: new Date(now) });
      const row = { _id: hour, count: 3, uniqueUserIds: ["7"] };
      rows.MetricsMessageGeneration = [row];
      const { body } = await get("/bot/activity");
      expect(body.timeline.at(-1)).toMatchObject({ hour, messages: 3 });
      expect(body.totals.messages).toBe(3);
    },
  );

  it("covers 24 whole clock hours and counts each account once", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-10T15:40:00Z"));
    rows.MetricsMessageGeneration = [
      { _id: "2026-03-09T16:00:00", count: 2, uniqueUserIds: ["7", null] },
      { _id: "2026-03-10T15:00:00", count: 3, uniqueUserIds: ["7", "8"] },
    ];
    const { body } = await get("/bot/activity");
    expect(body.timeline).toHaveLength(24);
    expect(body.timeline[0]).toMatchObject({
      hour: "2026-03-09T16:00:00",
      messages: 2,
      uniqueUsers: 1,
    });
    expect(body.timeline[23]).toMatchObject({ messages: 3, uniqueUsers: 2 });
    expect(body.totals).toMatchObject({ messages: 5, uniqueUsers: 2 });

    const transcriptions = queries.find(
      ({ collection }) => collection === "AudioTranscriptions",
    );
    expect(transcriptions?.match).toEqual({
      createdAt: { $gte: new Date("2026-03-09T16:00:00Z") },
    });
  });
});
