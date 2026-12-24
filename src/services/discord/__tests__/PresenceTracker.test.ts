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

const games = new Map<string, number>();
let streamer: Record<string, unknown> | null = null;
const db = {
  collection: (name: string) =>
    name === "GameActivity"
      ? {
          updateOne: async (filter: { name: string }) => {
            games.set(filter.name, (games.get(filter.name) ?? 0) + 1);
          },
          find: () => ({
            sort: () => ({
              limit: () => ({
                toArray: async () =>
                  [...games].map(([game, count]) => ({ name: game, count })),
              }),
            }),
          }),
        }
      : {
          findOneAndUpdate: async (
            _filter: object,
            update: { $set: object },
          ) => {
            const before = streamer;
            streamer = { ...streamer, ...update.$set };
            return before;
          },
          updateOne: async (_filter: object, update: { $set: object }) => {
            if (streamer?.isStreaming) {
              streamer = { ...streamer, ...update.$set };
            }
          },
          find: (filter: { timestamp: { $gte: Date } }) => ({
            toArray: async () =>
              streamer?.isStreaming &&
              (streamer.timestamp as Date) >= filter.timestamp.$gte
                ? [streamer]
                : [],
          }),
        },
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
    expect(games.get("Warcraft")).toBe(1);

    await update(presence(game), presence());
    await update(presence(), presence(game));
    expect(games.get("Warcraft")).toBe(2);
  });
});

describe("streams", () => {
  it("is over as soon as the presence says so", async () => {
    await update(presence(), presence(stream));
    expect(streamer?.isStreaming).toBe(true);
    await update(presence(stream), presence(game));
    expect(streamer?.isStreaming).toBe(false);
  });

  it("is over, too, when it stopped before the bot knew the member", async () => {
    await update(presence(), presence(stream));
    await update(null, presence());
    expect(streamer?.isStreaming).toBe(false);
  });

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
  function clientSeeing(intents: number[], ...activities: FakeActivity[]) {
    const presences = { cache: new Map([[USER_ID, presence(...activities)]]) };
    return {
      options: { intents: new IntentsBitField(intents) },
      guilds: { cache: new Map([[GUILD_ID, { presences }]]) },
    } as unknown as Client;
  }
  const GRANTED = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildPresences];
  const read = (client: Client) =>
    readPresencePanels(client, db as unknown as Db);

  beforeEach(async () => {
    await update(presence(), presence(game, stream));
  });

  it("names the games started and who streams now", async () => {
    expect(await read(clientSeeing(GRANTED, stream))).toEqual({
      topGames: [{ name: "Warcraft", players: 1 }],
      activeStreamers: ["ana"],
    });
  });

  it("names nobody whose stream ended while the bot was away", async () => {
    const { activeStreamers } = await read(clientSeeing(GRANTED, game));
    expect(activeStreamers).toEqual([]);
    streamer!.timestamp = new Date(Date.now() - 13 * HOUR);
    expect((await read(clientSeeing(GRANTED, stream))).activeStreamers).toEqual(
      [],
    );
  });

  it("is empty while Discord withholds presence", async () => {
    expect(
      await read(clientSeeing([GatewayIntentBits.Guilds], stream)),
    ).toEqual({ topGames: [], activeStreamers: [] });
  });
});
