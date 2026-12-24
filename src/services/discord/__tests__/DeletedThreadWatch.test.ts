// ============================================================
// DeletedThreadWatch.test.ts — threads deleted now, and while away
// ============================================================

import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ChannelType,
  DiscordAPIError,
  Events,
  RESTJSONErrorCodes,
} from "discord.js";
import type { Client } from "discord.js";
import { createFakeDb } from "#root/services/__tests__/support/fakeMongo.ts";
import DeletedThreadWatch from "../DeletedThreadWatch.ts";
import { readDeletedThreadIds } from "../DeletedThreads.ts";

const fakes = vi.hoisted(() => ({
  db: null as unknown,
  running: [] as Promise<void>[],
  sleep: vi.fn(),
  archivableChannels: vi.fn(),
  withdraw: vi.fn(),
}));
vi.mock("#root/services/MongoService.ts", () => ({
  default: { getDb: () => fakes.db },
}));
vi.mock("#root/services/DiscordUtilityService.ts", () => ({
  runEventHandler: (_name: string, handler: () => Promise<void>) => {
    const run = handler().catch(() => {});
    fakes.running.push(run);
    return run;
  },
}));
vi.mock("#root/services/discord/ArchivableChannels.ts", () => ({
  archivableChannels: fakes.archivableChannels,
}));
vi.mock("#root/services/discord/ReactionHighlights.ts", () => ({
  default: { withdraw: fakes.withdraw },
}));
vi.mock("@rodrigo-barraza/utilities-library", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  sleep: fakes.sleep,
}));

const GUILD_ID = "1";
const { UnknownChannel, MissingAccess } = RESTJSONErrorCodes;
const { PublicThread, GuildText } = ChannelType;

let messages: ReturnType<ReturnType<typeof createFakeDb>["collection"]>;
let client: EventEmitter;
const guild = {
  id: GUILD_ID,
  available: true,
  channels: { cache: new Map<string, object>() },
};
const get = vi.fn();

const refusal = (code: number) =>
  new DiscordAPIError({ code, message: "" }, code, 404, "GET", "", {});

function archived(channelId: string, type: ChannelType = PublicThread) {
  const channel = { id: channelId, type, parentId: "21" };
  messages.documents.push({ guildId: GUILD_ID, channelId, channel });
}

async function settle() {
  while (fakes.running.length > 0) await fakes.running.shift();
}

/** The bot has a new session, and hears of nothing that came before. */
async function comesBack() {
  client.emit(Events.ShardReady, 0);
  await settle();
}

beforeEach(() => {
  const db = createFakeDb();
  fakes.db = db;
  messages = db.collection("Messages");
  fakes.withdraw.mockReset().mockResolvedValue(undefined);
  fakes.sleep.mockReset().mockResolvedValue(undefined);
  fakes.archivableChannels.mockReset().mockResolvedValue(new Map());
  get.mockReset().mockRejectedValue(refusal(UnknownChannel));
  guild.available = true;
  guild.channels.cache.clear();
  vi.spyOn(console, "log").mockImplementation(() => {});
  client = Object.assign(new EventEmitter(), {
    guilds: { cache: new Map([[GUILD_ID, guild]]) },
    rest: { get },
  });
  DeletedThreadWatch.listen(client as unknown as Client);
});

it("lists a thread when Discord reports its deletion, and nothing else", async () => {
  archived("22");
  const thread = { id: "22", guild_id: GUILD_ID, parent_id: "21", type: 11 };
  const metadata = { thread_metadata: { archived: true } };
  client.emit(Events.Raw, {
    t: "THREAD_UPDATE",
    d: { ...thread, ...metadata },
  });
  client.emit(Events.Raw, { t: "CHANNEL_DELETE", d: { ...thread, type: 0 } });
  await settle();
  expect(await readDeletedThreadIds(GUILD_ID)).toEqual([]);

  client.emit(Events.Raw, { t: "THREAD_DELETE", d: thread });
  await settle();
  expect(await readDeletedThreadIds(GUILD_ID)).toEqual(["22"]);
  expect(messages.documents).toMatchObject([{ isDeleted: true }]);
});

it("lists a deleted thread once its cards are marked", async () => {
  fakes.withdraw.mockImplementation(async () => {
    expect(await readDeletedThreadIds(GUILD_ID)).toEqual([]);
  });
  const thread = { id: "22", guild_id: GUILD_ID, parent_id: "21", type: 11 };
  client.emit(Events.Raw, { t: "THREAD_DELETE", d: thread });
  await settle();
  expect(fakes.withdraw.mock.calls).toEqual([[client, "channel", ["22"]]]);
  expect(await readDeletedThreadIds(GUILD_ID)).toEqual(["22"]);
});

describe("after the bot was away", () => {
  it("lists a thread that was deleted meanwhile", async () => {
    archived("22");
    await comesBack();
    expect(get.mock.calls).toEqual([["/channels/22"]]);
    expect(await readDeletedThreadIds(GUILD_ID)).toEqual(["22"]);
    expect(messages.documents).toMatchObject([{ isDeleted: true }]);

    await comesBack();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["no access", refusal(MissingAccess)],
    ["no answer", new Error("socket hang up")],
  ])(
    "takes %s for no deletion, and asks again next time",
    async (_name, error) => {
      archived("22");
      get.mockRejectedValue(error);
      await comesBack();
      expect(await readDeletedThreadIds(GUILD_ID)).toEqual([]);
      expect(messages.documents[0]).not.toHaveProperty("isDeleted");

      await comesBack();
      expect(get).toHaveBeenCalledTimes(2);
    },
  );

  it("leaves a thread that Discord still knows", async () => {
    archived("22");
    get.mockResolvedValue({ id: "22" });
    await comesBack();
    expect(await readDeletedThreadIds(GUILD_ID)).toEqual([]);
  });

  it("asks only about threads that Discord does not list", async () => {
    archived("cached");
    archived("listed");
    archived("a deleted channel", GuildText);
    archived("22");
    guild.channels.cache.set("cached", {});
    fakes.archivableChannels.mockResolvedValue(new Map([["listed", {}]]));
    await comesBack();
    expect(get.mock.calls).toEqual([["/channels/22"]]);
  });

  it("asks slowly, one thread at a time", async () => {
    archived("22");
    archived("23");
    const order: string[] = [];
    fakes.sleep.mockImplementation(async (ms) => order.push(`${ms} ms`));
    get.mockImplementation(async (route) => order.push(route));
    await comesBack();
    const wait = "2000 ms";
    expect(order).toEqual([wait, "/channels/22", wait, "/channels/23"]);
  });

  it("looks once more when the bot was away again meanwhile", async () => {
    archived("22");
    archived("23");
    fakes.archivableChannels
      .mockResolvedValueOnce(new Map([["23", {}]]))
      .mockResolvedValue(new Map());
    get.mockImplementationOnce(async () => {
      client.emit(Events.ShardReady, 0);
      throw refusal(UnknownChannel);
    });
    await comesBack();
    expect(get.mock.calls).toEqual([["/channels/22"], ["/channels/23"]]);
    expect(await readDeletedThreadIds(GUILD_ID)).toEqual(["22", "23"]);
  });

  it("looks once more also when the look before it failed", async () => {
    archived("22");
    fakes.archivableChannels.mockImplementationOnce(async () => {
      client.emit(Events.ShardReady, 0);
      throw new Error("connection closed");
    });
    await comesBack();
    expect(await readDeletedThreadIds(GUILD_ID)).toEqual(["22"]);
  });

  it("asks nothing about a server that is down", async () => {
    archived("22");
    guild.available = false;
    await comesBack();
    expect(get).not.toHaveBeenCalled();
  });
});
