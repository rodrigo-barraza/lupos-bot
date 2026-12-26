// ============================================================
// LogFormatter.test.ts — the parts of a log line, to the byte
// ============================================================

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Collection } from "discord.js";
import type {
  Client,
  Guild,
  GuildMember,
  Interaction,
  Message,
  MessageReaction,
  Role,
  User,
  VoiceState,
} from "discord.js";
import LogFormatter from "../LogFormatter.ts";

const bold = (text: string) => `\x1b[1m${text}\x1b[0m`;
const faint = (text: string) => `\x1b[2m${text}\x1b[0m`;
const NOW = Date.parse("2026-01-05T19:05:09Z");
const TIME = `${bold("11:05:09 AM")} ${faint("on")} ${faint("January 05, 2026")} • ${faint(String(NOW))}`;
const WHITE = "\x1b[38;5;255m";
const RESET = "\x1b[0m";

const makeUser = (id: string, username: string) =>
  ({ id, username, globalName: null }) as User;
const inGuild = (id: string, username: string, guild: Guild) =>
  ({ user: makeUser(id, username), nickname: null, guild }) as GuildMember;
const named = <T>(id: string, name: string) => ({ id, name }) as T;

const userLine = (id: string, name: string) =>
  `\n    User: ${bold(name)} • ${faint(`<@${id}>`)}`;
const memberLine = (id: string, name: string) =>
  `\n    Member: ${name} • ${faint(`<@${id}>`)}`;
const clientLine = `\n    Client: ${bold("lupos")} • ${faint("<@99>")}`;
const guildLine = (id: string, name: string) =>
  `\n    Guild: ${bold(name)} • ${faint(id)}`;
const channelLine = (id: string, name: string) =>
  `\n    Channel: #${bold(name)} • ${faint(id)}`;

const client = { user: makeUser("99", "lupos") } as unknown as Client;
const den = named<Guild>("1", "Den");
const hall = named<Guild>("2", "Hall");
const ann = inGuild("10", "ann", den);
const ben = inGuild("11", "ben", hall);

const message = {
  id: "500",
  author: ann.user,
  member: ann,
  guild: den,
  channel: named("20", "general"),
  client,
  content: "hi there",
} as unknown as Message;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("globalFormatter: who and where", () => {
  it("says how long a member is timed out", () => {
    const [line] = LogFormatter.memberTimedOut(
      "timeOutUsers",
      { user: { id: "10", username: "ann" } } as GuildMember,
      { id: "1", name: "Den" } as Guild,
      60_000,
    );
    expect(line).toContain("Duration: 60000 ms");
  });

  it("is the time alone when it is told nothing", () => {
    expect(LogFormatter.globalFormatter({})).toEqual([TIME]);
  });

  it("puts the emoji, the blinking name, duration and ids in order", () => {
    expect(
      LogFormatter.globalFormatter({
        logEmoji: "🐺",
        logName: "HOWL",
        duration: 12.6,
        userId: "7",
        roleId: "8",
        role: named<Role>("30", "Pack"),
      }),
    ).toEqual([
      `${TIME}\n🐺 ${bold("\x1b[5mHOWL\x1b[0m")}` +
        "\n    Duration: 13 ms\n    User ID: 7" +
        `\n    Role: ${bold("Pack")} • ${faint("30")}\n    Role ID: 8`,
    ]);
  });

  it("reads a message: its author, place, words and address", () => {
    expect(LogFormatter.globalFormatter({ message })).toEqual([
      TIME +
        clientLine +
        memberLine("10", "ann") +
        guildLine("1", "Den") +
        channelLine("20", "general"),
      "\n    Message Content:",
      WHITE,
      "\nhi there",
      RESET,
      "\n    Message URL: https://discord.com/channels/1/20/500",
    ]);
  });

  it("a direct message without words has neither content nor address", () => {
    const direct = {
      ...message,
      member: null,
      guild: null,
      content: "",
    } as unknown as Message;
    expect(LogFormatter.globalFormatter({ message: direct })).toEqual([
      TIME + clientLine + userLine("10", "ann") + channelLine("20", "general"),
    ]);
  });

  it("a reaction is told of the one who reacted, as a user", () => {
    const reaction = {
      message,
      emoji: { name: "pog", id: "77" },
    } as unknown as MessageReaction;
    expect(LogFormatter.globalFormatter({ reaction, user: ben.user })[0]).toBe(
      TIME +
        clientLine +
        userLine("11", "ben") +
        `\n    Emoji: ${bold("pog")} • ${faint("<:pog:77>")}` +
        guildLine("1", "Den") +
        channelLine("20", "general"),
    );
    // Without one, the message's author.
    const parts = LogFormatter.globalFormatter({ reaction });
    expect(parts[0]).toContain(memberLine("10", "ann"));
    expect(parts).toContain("\nhi there");
  });

  it("reads a voice state", () => {
    const state = {
      member: ann,
      guild: den,
      channel: named("21", "lounge"),
      client,
    } as unknown as VoiceState;
    const lines =
      TIME + clientLine + memberLine("10", "ann") + guildLine("1", "Den");
    expect(LogFormatter.globalFormatter({ state })).toEqual([
      lines + channelLine("21", "lounge"),
    ]);
    const left = { ...state, channel: null } as unknown as VoiceState;
    expect(LogFormatter.globalFormatter({ state: left })).toEqual([lines]);
  });

  it("reads an interaction, in a server or in a direct message", () => {
    const interaction = {
      user: ann.user,
      member: ann,
      guild: den,
      channel: named("20", "general"),
      client,
      customId: "button",
    } as unknown as Interaction;
    expect(LogFormatter.globalFormatter({ interaction })).toEqual([
      TIME +
        clientLine +
        memberLine("10", "ann") +
        guildLine("1", "Den") +
        channelLine("20", "general"),
    ]);
    const direct = {
      user: ann.user,
      member: null,
      guild: null,
      channel: null,
      client,
    } as unknown as Interaction;
    expect(LogFormatter.globalFormatter({ interaction: direct })).toEqual([
      TIME + clientLine + userLine("10", "ann"),
    ]);
  });

  it("what is named outright wins over what a message says", () => {
    const line = (params: object) =>
      LogFormatter.globalFormatter({ message, ...params })[0];
    expect(line({ member: ben })).toBe(
      TIME +
        clientLine +
        memberLine("11", "ben") +
        guildLine("2", "Hall") +
        channelLine("20", "general"),
    );
    expect(line({ user: ben.user })).toContain(userLine("11", "ben"));
    expect(line({ user: ann.user, member: ben })).toContain(
      memberLine("11", "ben"),
    );
    expect(line({ member: ben, guild: den })).toContain(guildLine("1", "Den"));
    expect(line({ channel: { id: "22", name: "den" } })).toContain(
      channelLine("22", "den"),
    );
    const other = { user: makeUser("98", "wolf") } as unknown as Client;
    expect(line({ client: other })).toContain(`Client: ${bold("wolf")}`);
  });

  it("the later of two events wins: reaction, voice, interaction, message", () => {
    const from = (member: GuildMember) => ({
      user: member.user,
      member,
      guild: member.guild,
      channel: named("21", "lounge"),
      client,
    });
    const state = from(ben) as unknown as VoiceState;
    const interaction = from(ann) as unknown as Interaction;
    const reaction = { message, emoji: null } as unknown as MessageReaction;
    expect(LogFormatter.globalFormatter({ reaction, state })[0]).toContain(
      memberLine("11", "ben"),
    );
    expect(LogFormatter.globalFormatter({ state, interaction })[0]).toContain(
      memberLine("10", "ann"),
    );
  });
});

describe("globalFormatter: servers", () => {
  const sized = (size: number) => ({ cache: { size } });

  it("lists every count a server has, in order", () => {
    const people = [
      { user: { bot: false }, presence: { status: "online" } },
      { user: { bot: false }, presence: { status: "dnd" } },
      { user: { bot: false }, presence: { status: "offline" } },
      { user: { bot: true }, presence: { status: "idle" } },
      { user: { bot: true }, presence: null },
    ];
    const full = {
      ...den,
      memberCount: 5,
      premiumSubscriptionCount: 2,
      channels: sized(3),
      roles: sized(4),
      emojis: sized(6),
      stickers: sized(7),
      commands: sized(8),
      bans: sized(9),
      members: {
        cache: new Collection(people.map((person, i) => [String(i), person])),
      },
      verificationLevel: 1,
      preferredLocale: "en-US",
      createdAt: "then",
    } as unknown as Guild;
    const guilds = new Collection<string, Guild>([
      ["1", full],
      ["2", hall],
    ]);
    expect(LogFormatter.globalFormatter({ guilds })).toEqual([
      [
        TIME,
        `    - ${bold("Den")} • ${faint("1")}`,
        "      - (Members: 5)",
        "      - (Boosts: 2)",
        "      - (Channels: 3)",
        "      - (Roles: 4)",
        "      - (Emojis: 6)",
        "      - (Stickers: 7)",
        "      - (Commands: 8)",
        "      - (Bans: 9)",
        "      - (Online Members: 3)",
        "      - (Bots: 2)",
        "      - (Verification Level: 1)",
        "      - (Locale: en-US)",
        "      - (Created At: then)",
        `    - ${bold("Hall")} • ${faint("2")}`,
      ].join("\n"),
    ]);
  });

  it("leaves out what a server has none of", () => {
    const none = sized(0);
    const bare = {
      ...den,
      memberCount: 1,
      channels: none,
      roles: none,
      emojis: none,
      stickers: none,
      commands: none,
      bans: none,
      members: { cache: new Collection() },
    } as unknown as Guild;
    const guilds = new Collection<string, Guild>([["1", bare]]);
    expect(LogFormatter.globalFormatter({ guilds })).toEqual([
      `${TIME}\n    - ${bold("Den")} • ${faint("1")}\n      - (Members: 1)`,
    ]);
  });
});

describe("globalFormatter: what was made or read", () => {
  it("lists it in a fixed order, results and errors as they are", () => {
    const result = { title: "a page" };
    const error = new Error("broke");
    expect(
      LogFormatter.globalFormatter({
        error,
        caption: "a wolf",
        imageUrl: "https://image",
        hash: "abc",
        cached: false,
        transcription: "howl",
        audioUrl: "https://audio",
        result,
        url: "https://page",
        modelName: "wolf-1",
        modelType: "LOCAL",
      }),
    ).toEqual([
      TIME,
      "\n    Model Type: LOCAL",
      "\n    Model Name: wolf-1",
      "\n    URL: https://page",
      "\n    Result:",
      result,
      "\n    Audio URL: https://audio",
      "\n    Transcription:",
      WHITE,
      "\nhowl",
      RESET,
      `\n    Cached: \x1b[32mfalse${RESET}`,
      "\n    Hash: abc",
      "\n    Image URL: https://image",
      "\n    Caption:",
      WHITE,
      "\na wolf",
      RESET,
      "    Error:",
      error,
    ]);
  });
});

it("an entry fills in its emoji and name", () => {
  const error = new Error("broke");
  expect(LogFormatter.scrapeError("scrape", "https://page", error)).toEqual([
    `${TIME}\n❌ ${bold("\x1b[5m\x1b[41mSCRAPE ERROR\x1b[0m\x1b[0m")}`,
    "\n    URL: https://page",
    "    Error:",
    error,
  ]);
});
