// ============================================================
// PresenceTracker.test.ts — games and streams, written and read back
// ============================================================

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ActivityType,
  GatewayIntentBits,
  IntentsBitField,
  PresenceUpdateStatus,
} from "discord.js";
import type { Client, EmbedBuilder, Presence } from "discord.js";
import type { Db } from "mongodb";
import { GUILD_ID } from "#root/services/__tests__/support/fakeDiscord.ts";

const USER_ID = "300000000000000001";
const HOUR = 60 * 60 * 1000;

interface Game {
  name: string;
  starts?: number;
  startsSince?: Date;
  /** Every presence update there ever was, in the oldest documents. */
  count?: number;
}

const games = new Map<string, Game>();
const gameActivity = {
  createIndex: vi.fn(async (_keys: object, _options: object) => ""),
  updateOne: async (
    { name }: { name: string },
    update: { $inc: { starts: number }; $min: { startsSince: Date } },
    options: object,
  ) => {
    expect(options).toEqual({ upsert: true });
    const game = games.get(name) ?? { name };
    const { startsSince: now } = update.$min;
    games.set(name, {
      ...game,
      starts: (game.starts ?? 0) + update.$inc.starts,
      startsSince: game.startsSince ?? now,
    });
  },
  started: () => [...games.values()].filter(({ starts }) => starts),
  find: (filter: object) => {
    expect(filter).toEqual({ starts: { $gt: 0 } });
    return {
      sort: (order: object) => {
        expect(order).toEqual({ starts: -1 });
        const ranked = gameActivity
          .started()
          .sort((first, second) => second.starts! - first.starts!);
        return { limit: () => ({ toArray: async () => ranked }) };
      },
    };
  },
  aggregate: () => ({
    toArray: async () => {
      const dates = gameActivity.started().map((game) => +game.startsSince!);
      return dates.length ? [{ since: new Date(Math.min(...dates)) }] : [];
    },
  }),
};

let streamer: Record<string, unknown> | null = null;
const activeStreamers = {
  findOneAndUpdate: async (_filter: object, update: { $set: object }) => {
    const before = streamer;
    streamer = { ...streamer, ...update.$set };
    return before;
  },
  find: ({ userId }: { userId: { $in: string[] } }) => ({
    toArray: async () =>
      streamer && userId.$in.includes(streamer.userId as string)
        ? [streamer]
        : [],
  }),
};
const db = {
  collection: (name: string) =>
    name === "GameActivity" ? gameActivity : activeStreamers,
};
const send = vi.fn();
const addRoleToMember = vi.fn();

vi.mock("#root/config.ts", () => ({
  default: {
    GUILD_ID_PRIMARY: "100000000000000001",
    CHANNEL_ID_STREAMERS: "1",
    ROLE_ID_STREAMER: "2",
  },
}));
vi.mock("#root/services/MongoService.ts", () => ({
  default: { getClient: () => ({ db: () => db }) },
}));
vi.mock("#root/services/DiscordUtilityService.ts", () => ({
  default: { addRoleToMember, getChannelById: () => ({ send }) },
}));
vi.mock("#root/services/ScraperService.ts", () => ({
  default: { scrapeTwitchUrl: async () => null },
}));

const { default: PresenceTracker } = await import("../PresenceTracker.ts");
const { readPresencePanels } = await import("../PresencePanels.ts");

type FakeActivity = Partial<Presence["activities"][number]>;

const game: FakeActivity = { type: ActivityType.Playing, name: "Warcraft" };
const stream: FakeActivity = {
  type: ActivityType.Streaming,
  name: "Twitch",
  state: "Chess",
  details: "Blitz until I drop",
  url: "https://www.twitch.tv/ana",
};

function presence(...activities: FakeActivity[]): Presence {
  return {
    guild: { id: GUILD_ID },
    userId: USER_ID,
    member: { id: USER_ID },
    user: { id: USER_ID, username: "ana", displayAvatarURL: () => undefined },
    status: PresenceUpdateStatus.Online,
    activities,
  } as unknown as Presence;
}

const update = (before: Presence | null, after: Presence) =>
  PresenceTracker.handlePresenceUpdate({} as Client, before, after);

beforeEach(() => {
  games.clear();
  streamer = null;
  send.mockReset();
  addRoleToMember.mockReset();
});

describe("games", () => {
  it("counts a game once, when it is started", async () => {
    await update(presence(), presence(game));
    await update(presence(game), presence(game)); // went idle
    await update(presence(game), presence(game, stream));
    expect(games.get("Warcraft")?.starts).toBe(1);

    await update(presence(game), presence());
    await update(presence(), presence(game));
    expect(games.get("Warcraft")?.starts).toBe(2);
  });

  it("leaves the old count of presence updates as it was", async () => {
    games.set("Warcraft", { name: "Warcraft", count: 9000 });
    await update(presence(), presence(game));
    expect(games.get("Warcraft")).toEqual({
      name: "Warcraft",
      count: 9000,
      starts: 1,
      startsSince: expect.any(Date),
    });
  });
});

describe("streams", () => {
  it("announces what is streamed, not the platform's name twice", async () => {
    await update(presence(), presence(stream));
    const embed = (send.mock.calls[0][0] as { embeds: EmbedBuilder[] })
      .embeds[0].data;
    expect(embed.author?.name).toBe("ana is now live on Twitch!");
    expect(embed.description).toBe(`<@${USER_ID}> is streaming **Chess**`);
  });

  it("falls back to the title, then to no topic", async () => {
    await update(presence(), presence({ ...stream, state: null }));
    expect(streamer?.activityName).toBe("Blitz until I drop");
    streamer = null;
    await update(
      presence(),
      presence({
        ...stream,
        state: null,
        details: null,
        url: "https://www.youtube.com/watch?v=1",
      }),
    );
    const embed = (send.mock.calls[1][0] as { embeds: EmbedBuilder[] })
      .embeds[0].data;
    expect(embed.author?.name).toBe("ana is now live on YouTube!");
    expect(embed.description).toBe(`<@${USER_ID}> is streaming`);
  });

  it("does not announce the same stream again within three hours", async () => {
    await update(presence(), presence(stream));
    await update(presence(stream), presence());
    await update(presence(), presence(stream));
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("readPresencePanels", () => {
  function clientSeeing(intents: number[], ...seen: Presence[]) {
    const cache = new Map(seen.map((one, index) => [String(index), one]));
    return {
      options: { intents: new IntentsBitField(intents) },
      guilds: { cache: new Map([[GUILD_ID, { presences: { cache } }]]) },
    } as unknown as Client;
  }
  const GRANTED = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildPresences];
  const read = (...seen: Presence[]) =>
    readPresencePanels(clientSeeing(GRANTED, ...seen), db as unknown as Db);

  it("ranks games by their starts, and says since when it counts them", async () => {
    const day = (date: number) => new Date(Date.UTC(2026, 5, date));
    const add = (one: Game) => games.set(one.name, one);
    add({ name: "Old", count: 9000 });
    add({ name: "Chess", count: 700, starts: 2, startsSince: day(3) });
    add({ name: "Warcraft", starts: 5, startsSince: day(8) });
    expect(await read()).toMatchObject({
      topGames: [
        { name: "Warcraft", players: 5 },
        { name: "Chess", players: 2 },
      ],
      topGamesSince: day(3),
    });
  });

  it("ranks them from an index that holds no other game", async () => {
    gameActivity.createIndex.mockClear();
    vi.resetModules();
    const { readPresencePanels } = await import("../PresencePanels.ts");
    const readAgain = () =>
      readPresencePanels(clientSeeing(GRANTED), db as unknown as Db);
    gameActivity.createIndex.mockRejectedValueOnce(new Error("no primary"));
    await readAgain();
    await readAgain();
    await readAgain();
    const { calls } = gameActivity.createIndex.mock;
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual([
      { starts: -1, startsSince: 1 },
      { partialFilterExpression: { starts: { $gt: 0 } } },
    ]);
  });

  it("has no date before the first game was started", async () => {
    games.set("Old", { name: "Old", count: 9000 });
    const { topGames, topGamesSince } = await read();
    expect(topGames).toEqual([]);
    expect(topGamesSince).toBeNull();
  });

  it("names who streams now, also one it never saw start", async () => {
    const { activeStreamers } = await read(presence(stream));
    expect(activeStreamers).toEqual(["ana"]);
  });

  it("names them however long the stream lasts, and nobody after it", async () => {
    await update(presence(), presence(stream));
    streamer!.timestamp = new Date(Date.now() - 13 * HOUR);
    expect((await read(presence(stream))).activeStreamers).toEqual(["ana"]);
    expect((await read(presence(game))).activeStreamers).toEqual([]);
  });

  it("takes from the archive only a name Discord did not send", async () => {
    await update(presence(), presence(stream));
    const nameless = { ...presence(stream), user: null } as Presence;
    const stranger = { ...nameless, userId: "8" } as Presence;
    const { activeStreamers } = await read(nameless, stranger);
    expect(activeStreamers).toEqual(["ana"]);
  });

  it("is empty while Discord withholds presence", async () => {
    await update(presence(), presence(game, stream));
    const client = clientSeeing([GatewayIntentBits.Guilds], presence(stream));
    expect(await readPresencePanels(client, db as unknown as Db)).toEqual({
      topGames: [],
      topGamesSince: null,
      activeStreamers: [],
    });
  });
});
