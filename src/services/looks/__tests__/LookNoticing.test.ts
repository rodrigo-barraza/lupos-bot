// What he picks up on his own: remarks he may note, never draw from, and
// only where the owner switched it on.

import {
  askAboutLooks,
  CHANNEL_ID,
  GUILD_ID,
  keepLook,
  kept,
  lookOf,
  MARIN,
  NOW,
  server,
  trait,
  VESPER,
  YAMZ,
} from "./support/lookScene.ts";

import { EventEmitter } from "node:events";

import {
  Collection,
  Events,
  GatewayIntentBits,
  IntentsBitField,
  type Message,
} from "discord.js";

const settings = vi.hoisted(() => ({
  guildIds: [] as string[],
  intents: [] as number[],
}));
vi.mock("#root/services/BotSettingsService.ts", () => ({
  default: { get: () => settings.guildIds },
}));

const { default: DeletedMessageLogger } =
  await import("#root/services/discord/DeletedMessageLogger.ts");
const { forgetWhatWasRead, noticeLooks } = await import("../LookNoticing.ts");

const names: Record<string, string> = {
  [VESPER]: "Vesper",
  [YAMZ]: "Yamz",
  [MARIN]: "Marin",
};

let nextId = 1;
const said = (userId: string, words: string, extra: object = {}) =>
  ({
    id: String(nextId++),
    guildId: GUILD_ID,
    channelId: CHANNEL_ID,
    client: {
      options: { intents: new IntentsBitField(settings.intents) },
    },
    author: { id: userId, username: names[userId], bot: false },
    member: { displayName: names[userId] },
    cleanContent: words,
    createdTimestamp: NOW - 60_000,
    mentions: { users: new Collection(), members: new Collection() },
    ...extra,
  }) as unknown as Message;

const read = (messages: Message[], channel: unknown = server().channel) =>
  noticeLooks(
    Object.assign(messages.at(-1)!, { channel }),
    new Collection(messages.map((message) => [message.id, message])),
  );

const remarks = () => kept("PersonLookObservations").documents;

beforeEach(() => {
  settings.guildIds = [GUILD_ID];
  settings.intents = [GatewayIntentBits.MessageContent];
  forgetWhatWasRead();
});

describe("noticing", () => {
  it("notes a remark and changes no look by it", async () => {
    askAboutLooks.mockResolvedValue({
      remarks: [{ message: 1, about: VESPER, remark: "is basically a log" }],
      under18: [],
    });
    await read([said(YAMZ, "vesper is basically a log"), said(VESPER, "lol")]);
    expect(remarks()).toMatchObject([
      { aboutUserId: VESPER, authorId: YAMZ, remark: "is basically a log" },
    ]);
    expect(lookOf(VESPER)).toBeUndefined();
  });

  it("reads nothing where it is off, or where not everyone can read", async () => {
    settings.guildIds = [];
    await read([said(YAMZ, "vesper is a log")]);
    settings.guildIds = [GUILD_ID];
    await read(
      [said(YAMZ, "vesper is a log")],
      server({ isPublic: false }).channel,
    );
    settings.intents = [GatewayIntentBits.GuildMessages];
    await read([said(YAMZ, "vesper is a log")]);
    expect(askAboutLooks).not.toHaveBeenCalled();
  });

  it("pays for a message once", async () => {
    const message = said(YAMZ, "vesper is a log");
    await read([message]);
    await read([message]);
    expect(askAboutLooks).toHaveBeenCalledTimes(1);
    // Read again only for company: what it says is not noted anew.
    askAboutLooks.mockResolvedValue({
      remarks: [{ message: 1, about: YAMZ, remark: "a log" }],
    });
    await read([message, said(YAMZ, "lol")]);
    expect(remarks()).toEqual([]);
  });

  it("notes nothing that was said before their look was erased", async () => {
    keepLook(VESPER, { erasedAt: new Date(NOW - 30_000) });
    askAboutLooks.mockResolvedValue({
      remarks: [
        { message: 1, about: VESPER, remark: "a log" },
        { message: 2, about: VESPER, remark: "a fox" },
      ],
    });
    await read([
      said(YAMZ, "vesper is a log"),
      said(VESPER, "a fox, please", { createdTimestamp: NOW }),
    ]);
    expect(remarks()).toMatchObject([
      { remark: "a fox", saidAt: new Date(NOW) },
    ]);
  });

  it.each(["one by one", "in a purge"])(
    "notes nothing of messages deleted %s while he reads",
    async (how) => {
      const client = new EventEmitter();
      DeletedMessageLogger.forgetOnDelete(client as never);
      const messages = [said(YAMZ, "vesper is a log"), said(YAMZ, "a big one")];
      askAboutLooks.mockImplementationOnce(async () => {
        if (how === "in a purge") {
          const purged = new Map(messages.map((each) => [each.id, each]));
          client.emit(Events.MessageBulkDelete, purged, { id: CHANNEL_ID });
        } else {
          for (const each of messages) client.emit(Events.MessageDelete, each);
        }
        return {
          remarks: [
            { message: 1, about: YAMZ, remark: "a log" },
            { message: 2, about: YAMZ, remark: "a big log" },
          ],
        };
      });
      await read(messages);
      expect(remarks()).toEqual([]);
    },
  );

  it("drops remarks on people or messages it wasn't given, and slurs", async () => {
    askAboutLooks.mockResolvedValue({
      remarks: [
        { message: 9, about: VESPER, remark: "a log" },
        { message: 1, about: MARIN, remark: "a fox" },
        { message: 1, about: YAMZ, remark: "a slurword" },
        "nonsense",
      ],
    });
    await read([said(YAMZ, "hm")]);
    expect(remarks()).toEqual([]);
  });

  it("notes nothing about somebody who switched it off", async () => {
    keepLook(VESPER, { off: "subject" });
    askAboutLooks.mockResolvedValue({
      remarks: [{ message: 1, about: VESPER, remark: "a log" }],
    });
    await read([said(YAMZ, "vesper is a log"), said(VESPER, "no")]);
    expect(remarks()).toEqual([]);
  });

  it("erases and switches off whoever says they are under age", async () => {
    keepLook(VESPER, { traits: [trait()] });
    askAboutLooks.mockResolvedValue({
      remarks: [{ message: 1, about: VESPER, remark: "tiny" }],
      under18: [2],
    });
    await read([said(YAMZ, "vesper is tiny"), said(VESPER, "im 15 so yeah")]);
    expect(lookOf(VESPER)).toMatchObject({ traits: [], off: "minor" });
    expect(remarks()).toEqual([]);
  });
});
