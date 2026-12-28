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

import { Collection, type Message } from "discord.js";

const settings = vi.hoisted(() => ({ guildIds: [] as string[] }));
vi.mock("#root/services/BotSettingsService.ts", () => ({
  default: { get: () => settings.guildIds },
}));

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
    expect(askAboutLooks).not.toHaveBeenCalled();
  });

  it("pays for a message once", async () => {
    const message = said(YAMZ, "vesper is a log");
    await read([message]);
    await read([message]);
    expect(askAboutLooks).toHaveBeenCalledTimes(1);
  });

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
