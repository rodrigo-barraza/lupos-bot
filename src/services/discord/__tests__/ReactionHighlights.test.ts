// ============================================================
// ReactionHighlights.test.ts — from Discord's events to #highlights
// ============================================================
// Events are emitted as discord.js does; reactions are fakes whose users
// are asked for page by page, as after a restart. The post is read as the
// embeds sent, and Mongo is a list of cards.
// ============================================================

import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AttachmentFlags,
  AttachmentFlagsBitField,
  ChannelType,
  Collection,
  DiscordAPIError,
  Events,
  MessageReferenceType,
  ReactionType,
  StickerFormatType,
  embedLength,
} from "discord.js";
import type { APIEmbed, Client, EmbedBuilder, Message } from "discord.js";
import type { MongoClient } from "mongodb";
import {
  BOT_ID,
  GUILD_ID,
  OTHER_GUILD_ID,
  ReadMessageHistory,
  ViewChannel,
  makeChannel,
} from "#root/services/__tests__/support/fakeDiscord.ts";
import { matches } from "#root/services/__tests__/support/fakeMongo.ts";

const HIGHLIGHTS_ID = "210000000000000009";
const PUBLIC_ID = "210000000000000001";
const STAFF_ID = "210000000000000002";
const THREAD_ID = "220000000000000001";

type Card = Record<string, unknown> & { messageId: string };

let cards: Card[] = [];
const cardCollection = {
  createIndex: vi.fn(),
  findOne: async (filter: object) =>
    cards.find((card) => matches(card, { ...filter })) ?? null,
  find: (filter: object) => ({
    toArray: async () => cards.filter((card) => matches(card, { ...filter })),
  }),
  updateOne: vi.fn(
    async (
      { messageId }: Card,
      { $set }: { $set: object },
      options: object,
    ) => {
      expect(options).toEqual({ upsert: true });
      const known = cards.find((card) => card.messageId === messageId);
      if (known) Object.assign(known, $set);
      else cards.push({ messageId, ...$set });
    },
  ),
  deleteOne: async ({ messageId }: Card) => {
    cards = cards.filter((card) => card.messageId !== messageId);
  },
};
const highlights = {
  send: vi.fn(),
  edit: vi.fn(),
  fetch: vi.fn(),
  delete: vi.fn(),
};
const grantHighlightBonus = vi.fn();
const syncReactionsToMongo = vi.fn();
/** What the events set going, for `settle` to wait for. */
const running: Promise<void>[] = [];

vi.mock("#root/config.ts", () => ({
  default: {
    GUILD_ID_PRIMARY: "100000000000000001",
    CHANNEL_ID_HIGHLIGHTS: "210000000000000009",
    CHANNEL_ID_BOOTY_BAE: "210000000000000008",
  },
}));
vi.mock("#root/services/MongoService.ts", () => ({
  default: {
    getClient: () => ({}),
    getDb: () => ({ collection: () => cardCollection }),
  },
}));
vi.mock("#root/services/DiscordUtilityService.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runEventHandler: (_name: string, handler: () => Promise<void>) => {
    running.push(handler());
  },
  default: {
    syncReactionsToMongo,
    getChannelById: () => ({
      send: highlights.send,
      messages: { fetch: highlights.fetch, delete: highlights.delete },
    }),
    getDisplayNameFromUserOrMember: () => "Ana",
  },
}));
vi.mock("#root/services/ScraperService.ts", () => ({
  default: { scrapeTenor: async () => ({ image: "https://tenor.test/a.gif" }) },
}));
vi.mock("#root/jobs/event-driven/ReactJob.ts", () => ({
  default: { processJob: vi.fn() },
}));
vi.mock("#root/commands/utility/gold/activityGold.ts", () => ({
  default: { handleReactionReceived: vi.fn(), grantHighlightBonus },
}));

const { default: ReactionHighlights } =
  await import("../ReactionHighlights.ts");

function unknownMessage(): DiscordAPIError {
  return new DiscordAPIError(
    { code: 10008, message: "Unknown Message" },
    10008,
    404,
    "GET",
    "",
    {},
  );
}

const guild = {
  id: GUILD_ID,
  name: "Test Guild",
  roles: { everyone: { id: GUILD_ID } },
};

interface ChannelOptions {
  isPublic?: boolean;
  nsfw?: boolean;
  type?: ChannelType;
  parent?: ReturnType<typeof makeChannel>;
  /** The messages Discord hands out when asked. */
  holds?: object[];
}

function channel(id: string, options: ChannelOptions = {}) {
  const { isPublic = true, holds = [], type, ...rest } = options;
  const base = makeChannel({
    id,
    name: isPublic ? "general" : "staff",
    type: type ?? ChannelType.GuildText,
    grants: { [GUILD_ID]: isPublic ? [ViewChannel, ReadMessageHistory] : [] },
    ...rest,
  });
  type Wanted = string | { message: string; force: boolean };
  const fetch = vi.fn(async (wanted: Wanted) => {
    const messageId = typeof wanted === "string" ? wanted : wanted.message;
    const found = holds.find((held) => (held as Message).id === messageId);
    if (!found) throw unknownMessage();
    return found;
  });
  return Object.assign(base, { guild, messages: { fetch } });
}

interface FakeReaction {
  emoji?: { name: string; id: string | null; animated?: boolean };
  /** Who reacted, by number. */
  by: number[];
  burstBy?: number[];
  /** Everyone reacted since the message entered the cache. */
  cached?: "in full" | "by id";
}

/** People have numbers; Lupos is the bot. */
const LUPOS = Number(BOT_ID);
const makeUser = (id: string) => ({ id, bot: id === String(1000 + LUPOS) });

function react({ emoji, by, burstBy = [], cached }: FakeReaction) {
  const fetch = vi.fn(
    async ({
      type,
      limit,
      after,
    }: {
      type: ReactionType;
      limit: number;
      after?: string;
    }) => {
      const ids = (type === ReactionType.Super ? burstBy : by)
        .map((number) => String(1000 + number))
        .filter((id) => !after || id > after)
        .slice(0, limit);
      return new Collection(ids.map((id) => [id, makeUser(id)]));
    },
  );
  const known = (cached ? by : []).map((number) => {
    const user = makeUser(String(1000 + number));
    return cached === "by id" ? { id: user.id, partial: true } : user;
  });
  return {
    emoji: emoji ?? { name: "🔥", id: null },
    count: by.length + burstBy.length,
    countDetails: { normal: by.length, burst: burstBy.length },
    users: {
      cache: new Collection(known.map((user) => [user.id, user])),
      fetch,
    },
  };
}

function media(...files: [name: string, contentType?: string][]) {
  return new Collection(
    files.map(([name, contentType], index) => [
      String(index),
      {
        name,
        contentType,
        url: `https://cdn.test/${name}`,
        spoiler: name.startsWith("SPOILER_"),
        flags: new AttachmentFlagsBitField(),
      },
    ]),
  );
}

const emptyMedia = () => ({
  attachments: media(),
  stickers: new Collection<string, object>(),
});

let messageId = "4000";

function makeReacted(reactions: FakeReaction[], overrides: object = {}) {
  return {
    id: messageId,
    url: "https://discord.com/channels/1/2/3",
    content: "look at this",
    guild,
    channel: channel(PUBLIC_ID),
    channelId: PUBLIC_ID,
    author: { id: "7", avatar: null },
    member: null,
    createdTimestamp: 1_700_000_000_000,
    reference: null,
    system: false,
    ...emptyMedia(),
    reactions: {
      cache: new Collection(reactions.map((r, i) => [String(i), react(r)])),
    },
    ...overrides,
  } as unknown as Message;
}

const people = (count: number, from = 1) =>
  Array.from({ length: count }, (_, index) => index + from);

const channels = { cache: new Map<string, object>() };
let client: EventEmitter;

function knows(...known: ReturnType<typeof channel>[]) {
  for (const one of known) channels.cache.set(one.id, one);
}

/** Waits for everything the events so far have set going. */
async function settle() {
  while (running.length > 0) await running.shift();
}

const user = { id: "1001", username: "ben" };

async function added(message: Message) {
  client.emit(Events.MessageReactionAdd, { message }, user);
  await settle();
}

async function takenBack(message: Message) {
  client.emit(Events.MessageReactionRemove, { message }, user);
  await settle();
}

/** A packet of the gateway about something in the server. */
function gateway(type: string, data: object) {
  client.emit(Events.Raw, { t: type, d: { guild_id: GUILD_ID, ...data } });
}

/** A card already in #highlights, about this test's message. */
function posted(card: Partial<Card> = {}) {
  cards.push({
    messageId,
    highlightMessageId: "900",
    channelId: PUBLIC_ID,
    quotedMessageId: null,
    quotedChannelId: null,
    ...card,
  });
}

function sent(call = highlights.send.mock.calls[0]): APIEmbed[] {
  const [{ embeds }] = call as [{ embeds: EmbedBuilder[] }];
  return embeds.map((embed) => embed.toJSON());
}

function field(embed: APIEmbed, name: string): string | undefined {
  return embed.fields?.find((candidate) => candidate.name === name)?.value;
}

beforeEach(() => {
  messageId = String(Number(messageId) + 1);
  cards = [];
  running.length = 0;
  channels.cache.clear();
  client = Object.assign(new EventEmitter(), { channels });
  grantHighlightBonus.mockReset();
  syncReactionsToMongo.mockReset();
  highlights.send.mockReset().mockResolvedValue({ id: "900" });
  highlights.edit.mockReset();
  highlights.fetch.mockReset().mockResolvedValue({ edit: highlights.edit });
  highlights.delete.mockReset();
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level)
      .mockReset()
      .mockImplementation(() => {});
  }
  ReactionHighlights.listen(client as unknown as Client, {} as MongoClient);
});

afterEach(async () => {
  await settle();
  expect(console.error).not.toHaveBeenCalled();
});

describe("who counts", () => {
  it("counts each person once, whatever they reacted with", async () => {
    const emoji = { name: "❤️", id: null };
    await added(makeReacted([{ by: people(4) }, { emoji, by: people(4) }]));
    expect(highlights.send).not.toHaveBeenCalled();

    await added(makeReacted([{ by: people(4) }, { emoji, by: [4, 5] }]));
    expect(field(sent()[0], "Reactions")).toBe("🔥 4  ❤️ 2\n5 people reacted");
  });

  it("asks for every page and for super reactions", async () => {
    await added(makeReacted([{ by: people(150), burstBy: people(3, 200) }]));
    expect(field(sent()[0], "Reactions")).toBe("🔥 153\n153 people reacted");
  });

  it.each([undefined, "in full", "by id"] as const)(
    "a bot's reaction is not a person's (in the cache: %s)",
    async (cached) => {
      await added(makeReacted([{ by: [...people(4), LUPOS], cached }]));
      expect(highlights.send).not.toHaveBeenCalled();

      const eyes = { emoji: { name: "👀", id: null }, by: [LUPOS], cached };
      await added(makeReacted([{ by: [...people(5), LUPOS], cached }, eyes]));
      expect(field(sent()[0], "Reactions")).toBe("🔥 5\n5 people reacted");
    },
  );

  it("shows a custom emoji as itself, with its picture", async () => {
    const emoji = { name: "pog", id: "555", animated: true };
    await added(makeReacted([{ emoji, by: people(5) }]));
    const [card] = sent();
    expect(field(card, "Reactions")).toMatch(/^<a:pog:555> 5\n/);
    expect(card.thumbnail?.url).toBe(
      "https://cdn.discordapp.com/emojis/555.gif",
    );
    expect(card.footer?.text).toBe("Test Guild");
  });
});

const replyTo = (channelId: string) => ({
  reference: { type: MessageReferenceType.Default, messageId: "77", channelId },
});
const parent = (content: string, overrides: object = {}) => ({
  id: "77",
  url: "https://discord.com/channels/1/2/77",
  content,
  ...emptyMedia(),
  ...overrides,
});

describe("what may be shown", () => {
  const thread = (under: ReturnType<typeof channel>) =>
    channel(THREAD_ID, { type: ChannelType.PublicThread, parent: under });

  it.each([
    ["a channel not everyone can read", channel(STAFF_ID, { isPublic: false })],
    ["an age-restricted channel", channel("31", { nsfw: true })],
    ["a thread under one", thread(channel("31", { nsfw: true }))],
    ["a thread under the excluded one", thread(channel("210000000000000008"))],
    ["#highlights itself", channel(HIGHLIGHTS_ID)],
  ])("nothing from %s", async (_name, source) => {
    const place = { channel: source, channelId: source.id };
    await added(makeReacted([{ by: people(9) }], place));
    expect(highlights.send).not.toHaveBeenCalled();
  });

  it("no notice that Discord wrote", async () => {
    await added(makeReacted([{ by: people(9) }], { system: true }));
    expect(highlights.send).not.toHaveBeenCalled();
  });

  it("what a bot wrote, Lupos too", async () => {
    const author = { id: BOT_ID, avatar: null, bot: true };
    await added(makeReacted([{ by: people(5) }], { author }));
    expect(highlights.send).toHaveBeenCalledTimes(1);
  });

  it("a reaction in a DM is ignored", async () => {
    const direct = makeReacted([{ by: people(9) }], { guild: null });
    await added(direct);
    await takenBack(direct);
    expect(highlights.send).not.toHaveBeenCalled();
  });

  it("shows a forwarded message's text", async () => {
    const snapshot = { content: "forwarded words", ...emptyMedia() };
    await added(
      makeReacted([{ by: people(5) }], {
        content: "",
        reference: {
          type: MessageReferenceType.Forward,
          messageId: "77",
          channelId: STAFF_ID,
        },
        messageSnapshots: new Collection([["77", snapshot]]),
      }),
    );
    expect(field(sent()[0], "Forwarded")).toBe("forwarded words");
  });
});

describe("the message it answers", () => {
  async function quoteOf(content: string) {
    knows(channel(PUBLIC_ID, { holds: [parent(content)] }));
    await added(makeReacted([{ by: people(5) }], replyTo(PUBLIC_ID)));
    return field(sent()[0], "Replying To");
  }

  it("is quoted, cut to what an embed holds", async () => {
    const quote = await quoteOf("x".repeat(3000));
    expect(quote).toHaveLength(1024);
    expect(quote?.endsWith("…")).toBe(true);
  });

  it("keeps a long spoiler hidden where it is cut", async () => {
    const quote = await quoteOf(`so ||${"secret ".repeat(300)}|| yes`);
    expect(quote!.length).toBeLessThanOrEqual(1024);
    expect(quote!.replace(/\|\|[^|]*\|\|/g, "")).not.toContain("secret");
  });

  it("is cut between emojis, not through one", async () => {
    const quote = await quoteOf(`.${"😀".repeat(900)}`);
    expect(quote?.isWellFormed()).toBe(true);
  });

  it("is left out when the card has no room for it", async () => {
    const url = `https://discord.com/${"9".repeat(250)}`;
    const files = ["a.mp4", "b.ogg", "c.pdf"].map((name): [string] => [name]);
    const long = { url, attachments: media(...files), content: "." };
    const emoji = (id: number) => ({ name: "e".repeat(32), id: String(id) });
    const reactions = people(40).map((id) => ({ emoji: emoji(id), by: [id] }));
    await added(makeReacted(reactions, long));
    const used = embedLength(sent()[0]);
    highlights.send.mockClear();

    knows(channel(PUBLIC_ID, { holds: [parent("words ".repeat(99))] }));
    const content = "x".repeat(6000 - used - 20);
    const full = { ...long, ...replyTo(PUBLIC_ID), content, id: "full" };
    await added(makeReacted(reactions, full));
    expect(field(sent()[0], "Replying To")).toBeUndefined();
  });

  it.each([
    ["is deleted", channel(PUBLIC_ID)],
    [
      "is private",
      channel(STAFF_ID, { isPublic: false, holds: [parent("secret")] }),
    ],
    [
      "is in an age-restricted channel",
      channel("31", { nsfw: true, holds: [parent("secret")] }),
    ],
    [
      "is a notice Discord wrote",
      channel(PUBLIC_ID, { holds: [parent("secret", { system: true })] }),
    ],
  ])("is left out when it %s", async (_name, source) => {
    knows(source);
    await added(makeReacted([{ by: people(5) }], replyTo(source.id)));
    expect(JSON.stringify(sent())).not.toContain("secret");
    expect(field(sent()[0], "Replying To")).toBeUndefined();
  });
});

describe("pictures and other media", () => {
  const SOURCE = "https://discord.com/channels/1/2/3";

  async function post(overrides: object) {
    await added(makeReacted([{ by: people(5) }], overrides));
    return sent();
  }

  it("shows up to four pictures as one gallery, and links to the rest", async () => {
    const names = people(5).map((n): [string, string] => [
      `${n}.png`,
      "image/png",
    ]);
    const embeds = await post({ attachments: media(...names) });
    expect(embeds.map(({ image }) => image?.url)).toEqual(
      people(4).map((n) => `https://cdn.test/${n}.png`),
    );
    expect(new Set(embeds.map(({ url }) => url)).size).toBe(1);
    expect(field(embeds[0], "Attachments")).toContain("See all 5 pictures");
  });

  it("links to a spoiler picture instead of showing it", async () => {
    const attachments = media(
      ["SPOILER_end.png", "image/png"],
      ["flagged.png", "image/png"],
      ["plain.png", "image/png"],
    );
    attachments.get("1")!.flags.add(AttachmentFlags.IsSpoiler);
    const embeds = await post({ attachments });
    expect(embeds.map(({ image }) => image?.url)).toEqual([
      "https://cdn.test/plain.png",
    ]);
    expect(field(embeds[0], "Attachments")).toBe(
      `[See the 2 spoiler pictures](${SOURCE})`,
    );
  });

  it("links to a quoted spoiler picture, too", async () => {
    const attachments = media(["SPOILER_end.png", "image/png"]);
    const quoted = parent("the end", { attachments });
    knows(channel(PUBLIC_ID, { holds: [quoted] }));
    const [card] = await post(replyTo(PUBLIC_ID));
    expect(card.image).toBeUndefined();
    expect(field(card, "Attachments")).toBe(
      `[See the spoiler picture](${quoted.url})`,
    );
  });

  it("links to a video instead of putting it where a picture goes", async () => {
    const [card, ...rest] = await post({
      attachments: media(["clip.mp4", "video/mp4"]),
    });
    expect(rest).toEqual([]);
    expect(card.image).toBeUndefined();
    expect(field(card, "Attachments")).toBe(`[Watch the video](${SOURCE})`);
  });

  it("names a Lottie sticker, which is no picture", async () => {
    const sticker = {
      name: "Wave",
      format: StickerFormatType.Lottie,
      url: "https://cdn.test/wave.json",
    };
    const [card] = await post({ stickers: new Collection([["1", sticker]]) });
    expect(card.image).toBeUndefined();
    expect(field(card, "Attachments")).toBe("Sticker: Wave");
  });

  it("shows the animation behind a Tenor link, unless it is a spoiler", async () => {
    const link = "https://tenor.com/view/cat-1";
    const [card] = await post({ content: `${link} lol` });
    expect(card.image?.url).toBe("https://tenor.test/a.gif");

    highlights.send.mockClear();
    const [hidden] = await post({
      id: `${messageId}0`,
      content: `||${link}||`,
    });
    expect(hidden.image).toBeUndefined();
  });
});

describe("a highlight already posted", () => {
  const edited = () => sent(highlights.edit.mock.calls.at(-1));

  it("is edited, with its whole gallery, and earns no second bonus", async () => {
    const attachments = media(["1.png", "image/png"], ["2.png", "image/png"]);
    await added(makeReacted([{ by: people(5) }], { attachments }));
    await added(makeReacted([{ by: people(6) }], { attachments }));
    expect(highlights.send).toHaveBeenCalledTimes(1);
    expect(edited()).toHaveLength(2);
    expect(field(edited()[0], "Reactions")).toContain("6 people reacted");
    expect(grantHighlightBonus).toHaveBeenCalledTimes(1);
  });

  it("is edited, not posted again, when Mongo did not take it", async () => {
    cardCollection.updateOne.mockRejectedValueOnce(new Error("no primary"));
    await added(makeReacted([{ by: people(5) }]));
    expect(cards).toEqual([]);
    await added(makeReacted([{ by: people(6) }]));
    expect(highlights.send).toHaveBeenCalledTimes(1);
    expect(highlights.edit).toHaveBeenCalledTimes(1);
  });

  it("follows removed reactions down", async () => {
    posted();
    await takenBack(makeReacted([{ by: people(3) }]));
    expect(field(edited()[0], "Reactions")).toBe("🔥 3\n3 people reacted");
  });

  it("goes up again from three to four after a restart", async () => {
    posted();
    await added(makeReacted([{ by: people(4) }]));
    expect(field(edited()[0], "Reactions")).toBe("🔥 4\n4 people reacted");
    expect(highlights.send).not.toHaveBeenCalled();
  });

  it("follows when a moderator clears one emoji, or all of them", async () => {
    posted();
    const left = makeReacted([{ by: people(2) }]);
    client.emit(Events.MessageReactionRemoveEmoji, { message: left });
    await settle();
    expect(field(edited()[0], "Reactions")).toBe("🔥 2\n2 people reacted");

    const bare = makeReacted([]);
    client.emit(Events.MessageReactionRemoveAll, bare, new Collection());
    await settle();
    expect(field(edited()[0], "Reactions")).toBe("0 people reacted");
    expect(syncReactionsToMongo.mock.calls.map(([message]) => message)).toEqual(
      [left, bare],
    );
  });

  it("is never posted by a removal, not even again after it was deleted", async () => {
    await takenBack(makeReacted([{ by: people(8) }]));
    posted();
    highlights.fetch.mockRejectedValue(unknownMessage());
    await takenBack(makeReacted([{ by: people(8) }]));
    expect(highlights.send).not.toHaveBeenCalled();
  });
});

describe("what is deleted leaves #highlights", () => {
  const deletions: [name: string, delete_: (id: string) => void][] = [
    ["deleted", (id) => gateway("MESSAGE_DELETE", { id })],
    ["purged", (id) => gateway("MESSAGE_DELETE_BULK", { ids: ["1", id] })],
  ];

  it.each(deletions)("a card whose message is %s", async (_name, delete_) => {
    posted();
    posted({ messageId: "another", highlightMessageId: "901" });
    delete_(messageId);
    await settle();
    expect(highlights.delete.mock.calls).toEqual([["900"]]);
    expect(cards.map((card) => card.messageId)).toEqual(["another"]);
  });

  it.each(deletions)(
    "a message %s while its card waits in line",
    async (_name, delete_) => {
      let release = (_card: { id: string }) => {};
      highlights.send.mockReturnValueOnce(
        new Promise((resolve) => (release = resolve)),
      );
      const first = makeReacted([{ by: people(5) }], { id: `${messageId}0` });
      client.emit(Events.MessageReactionAdd, { message: first }, user);
      const waiting = makeReacted([{ by: people(5), cached: "in full" }]);
      client.emit(Events.MessageReactionAdd, { message: waiting }, user);
      await vi.waitFor(() => expect(highlights.send).toHaveBeenCalled());

      delete_(messageId);
      release({ id: "901" });
      await settle();
      expect(highlights.send).toHaveBeenCalledTimes(1);
      expect(cards.map((card) => card.messageId)).toEqual([first.id]);
    },
  );

  it("a message deleted while its card is being drawn", async () => {
    const message = makeReacted([{ by: people(5) }]);
    const [reaction] = message.reactions.cache.values();
    const fetchUsers = reaction.users.fetch.bind(reaction.users);
    reaction.users.fetch = vi.fn(async (options) => {
      gateway("MESSAGE_DELETE", { id: messageId });
      return fetchUsers(options);
    }) as typeof fetchUsers;
    await added(message);
    expect(reaction.users.fetch).toHaveBeenCalled();
    expect(highlights.send).not.toHaveBeenCalled();
  });

  it("a card posted in the moment its message is deleted", async () => {
    highlights.send.mockImplementationOnce(async () => {
      gateway("MESSAGE_DELETE", { id: messageId });
      return { id: "900" };
    });
    await added(makeReacted([{ by: people(5) }]));
    expect(highlights.delete).toHaveBeenCalledWith("900");
    expect(cards).toEqual([]);
  });

  it("the quote of a deleted message, not the card around it", async () => {
    const source = channel(PUBLIC_ID, { holds: [parent("my secret")] });
    knows(source);
    const reply = makeReacted([{ by: people(5) }], replyTo(PUBLIC_ID));
    await added(reply);
    expect(field(sent()[0], "Replying To")).toBe("my secret");

    knows(channel(PUBLIC_ID, { holds: [reply] }));
    gateway("MESSAGE_DELETE", { id: "77" });
    await settle();
    const [[{ embeds }]] = highlights.edit.mock.calls as [
      [{ embeds: EmbedBuilder[] }],
    ];
    expect(embeds[0].data.description).toBe("look at this");
    expect(JSON.stringify(embeds)).not.toContain("secret");
    expect(highlights.delete).not.toHaveBeenCalled();
  });

  it("the card, when its own message can no longer be read without the quote", async () => {
    posted({ quotedMessageId: "77", quotedChannelId: PUBLIC_ID });
    knows(channel(PUBLIC_ID));
    gateway("MESSAGE_DELETE", { id: "77" });
    await settle();
    expect(highlights.delete).toHaveBeenCalledWith("900");
  });

  it("all a deleted thread held: its cards, and quotes from it", async () => {
    const reply = makeReacted([{ by: people(5) }], replyTo(THREAD_ID));
    knows(channel(PUBLIC_ID, { holds: [reply] }));
    posted({ quotedMessageId: "77", quotedChannelId: THREAD_ID });
    posted({
      messageId: "in the thread",
      highlightMessageId: "901",
      channelId: THREAD_ID,
    });
    gateway("THREAD_DELETE", { id: THREAD_ID, parent_id: PUBLIC_ID });
    await settle();
    expect(highlights.delete.mock.calls).toEqual([["901"]]);
    expect(highlights.edit).toHaveBeenCalledTimes(1);
    expect(cards).toMatchObject([{ messageId, quotedMessageId: null }]);
  });

  it("a card a moderator took out before", async () => {
    posted();
    highlights.delete.mockRejectedValue(unknownMessage());
    gateway("MESSAGE_DELETE", { id: messageId });
    await settle();
    expect(cards).toEqual([]);
  });

  it("nothing for a deletion in another server", async () => {
    posted();
    gateway("MESSAGE_DELETE", { id: messageId, guild_id: OTHER_GUILD_ID });
    await settle();
    expect(highlights.delete).not.toHaveBeenCalled();
  });
});
