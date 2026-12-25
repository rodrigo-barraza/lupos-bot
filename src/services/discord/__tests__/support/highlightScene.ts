// ============================================================
// highlightScene — a server whose messages are reacted to
// ============================================================
// Events are emitted as discord.js does; reactions are fakes whose users
// are asked for page by page, as after a restart. Cards are read as the
// embeds sent, and Mongo is kept in memory. Import it before the module
// under test: it stands in for what that one imports.
// ============================================================

import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, vi } from "vitest";
import {
  AttachmentFlagsBitField,
  ChannelType,
  Collection,
  DiscordAPIError,
  Events,
  MessageReferenceType,
  RESTJSONErrorCodes,
  ReactionType,
} from "discord.js";
import type { APIEmbed, Client, EmbedBuilder, Message } from "discord.js";
import {
  BOT_ID,
  GUILD_ID,
  ReadMessageHistory,
  ViewChannel,
  makeChannel,
} from "#root/services/__tests__/support/fakeDiscord.ts";
import {
  FakeCollection,
  createFakeDb,
} from "#root/services/__tests__/support/fakeMongo.ts";

export const PUBLIC_ID = "210000000000000001";
export const STAFF_ID = "210000000000000002";
export const EXCLUDED_ID = "210000000000000008";
export const HIGHLIGHTS_ID = "210000000000000009";
export const THREAD_ID = "220000000000000001";

// ─── Mongo ──────────────────────────────────────────────────────

/** When a card was first posted is of no interest here. */
class Cards extends FakeCollection {
  updateOne(
    ...[filter, update, options]: Parameters<FakeCollection["updateOne"]>
  ) {
    const { $setOnInsert, ...rest } = update;
    expect($setOnInsert).toEqual(options && { createdAt: expect.any(Date) });
    return super.updateOne(filter, rest, options);
  }
}

const db = createFakeDb();
export const cards = new Cards();
db.collections.set("HighlightPosts", cards);
export const archive = db.collection("Messages");
export const deletedThreads = db.collection("DeletedThreads");

// ─── What the module under test imports ─────────────────────────

export const highlights = {
  send: vi.fn(),
  edit: vi.fn(),
  delete: vi.fn(),
  fetch: vi.fn(),
};
export const grantHighlightBonus = vi.fn();
export const syncReactionsToMongo = vi.fn();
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
  default: { getClient: () => ({}), getDb: () => db },
}));
vi.mock("#root/services/discord/EventHandler.ts", () => ({
  runEventHandler: (_name: string, handler: () => Promise<void>) => {
    const run = handler();
    running.push(run);
    return run;
  },
}));
vi.mock("#root/services/DiscordUtilityService.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  default: {
    syncReactionsToMongo,
    getChannelById: () => ({
      send: highlights.send,
      messages: {
        edit: highlights.edit,
        delete: highlights.delete,
        fetch: highlights.fetch,
      },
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

// ─── Discord ────────────────────────────────────────────────────

/** Discord's answer to a request it does not grant. */
export function refusal(reason: keyof typeof RESTJSONErrorCodes) {
  const code = RESTJSONErrorCodes[reason] as number;
  const status = reason.startsWith("Unknown") ? 404 : 403;
  const body = { code, message: reason };
  return new DiscordAPIError(body, code, status, "GET", "", {});
}

const guild = {
  id: GUILD_ID,
  name: "Test Guild",
  roles: { everyone: { id: GUILD_ID } },
  members: { cache: new Map(), fetch: async () => null },
};

type FakeChannel = ReturnType<typeof channel>;

interface ChannelOptions {
  isPublic?: boolean;
  nsfw?: boolean;
  type?: ChannelType;
  parent?: ReturnType<typeof makeChannel>;
  parentId?: string;
  /** The messages Discord hands out when asked. */
  holds?: object[];
}

export function channel(id: string, options: ChannelOptions = {}) {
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
    if (!found) throw refusal("UnknownMessage");
    if (!("channel" in found)) Object.assign(found, { channel: self });
    return found;
  });
  const self = Object.assign(base, { guild, messages: { fetch } });
  return self;
}

export const threadUnder = (parent: FakeChannel, holds: object[] = []) =>
  channel(THREAD_ID, { type: ChannelType.PublicThread, parent, holds });

/** The channels discord.js holds, which are all there are. */
const cache = new Map<string, FakeChannel>();
export const fetchChannel = vi.fn();
export let client: EventEmitter;

export function knows(...known: FakeChannel[]) {
  for (const one of known) cache.set(one.id, one);
}

export interface FakeReaction {
  emoji?: { name: string; id: string | null; animated?: boolean };
  /** Who reacted, by number. */
  by: number[];
  burstBy?: number[];
  /** Everyone reacted since the message entered the cache. */
  cached?: "in full" | "by id";
}

/** People have numbers; Lupos is the bot. */
export const LUPOS = Number(BOT_ID);
export const people = (count: number, from = 1) =>
  Array.from({ length: count }, (_, index) => index + from);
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

export function media(...files: [name: string, contentType?: string][]) {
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

export const emptyMedia = () => ({
  embeds: [],
  attachments: media(),
  stickers: new Collection<string, object>(),
  messageSnapshots: new Collection<string, object>(),
});

/** The message of the test that runs. */
export let messageId = "4000";

export function makeReacted(reactions: FakeReaction[], overrides: object = {}) {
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

/** The message that others answer, by default. */
export const parent = (content: string, overrides: object = {}) => ({
  id: "77",
  url: "https://discord.com/channels/1/2/77",
  content,
  ...emptyMedia(),
  ...overrides,
});

export const replyTo = (channelId: string) => ({
  reference: { type: MessageReferenceType.Default, messageId: "77", channelId },
});

// ─── What happens ───────────────────────────────────────────────

const { setImmediate } = globalThis;

/** Waits for everything the events so far have set going, cards included. */
export async function settle() {
  while (running.length > 0) await running.shift();
  // Nothing here waits for a clock or a network: a turn is enough.
  await new Promise((resolve) => setImmediate(resolve));
  if (running.length > 0) await settle();
}

export const user = { id: "1001", username: "ben" };

export async function added(message: Message) {
  client.emit(Events.MessageReactionAdd, { message }, user);
  await settle();
}

export async function takenBack(message: Message) {
  client.emit(Events.MessageReactionRemove, { message }, user);
  await settle();
}

/** A packet of the gateway about something in the server. */
export function gateway(type: string, data: object) {
  client.emit(Events.Raw, { t: type, d: { guild_id: GUILD_ID, ...data } });
}

// ─── The cards ──────────────────────────────────────────────────

/** A card already in #highlights, about this test's message. */
export function posted(card: object = {}) {
  cards.documents.push({
    messageId,
    highlightMessageId: "900",
    guildId: GUILD_ID,
    channelId: PUBLIC_ID,
    parentChannelId: null,
    quotedMessageId: null,
    quotedChannelId: null,
    quotedParentChannelId: null,
    ...card,
  });
}

export function sent(call = highlights.send.mock.calls[0]): APIEmbed[] {
  const [{ embeds }] = call as [{ embeds: EmbedBuilder[] }];
  return embeds.map((embed) => embed.toJSON());
}

/** The card as it was last edited. */
export const edited = () => sent(highlights.edit.mock.calls.at(-1)!.slice(1));

export function field(embed: APIEmbed, name: string): string | undefined {
  return embed.fields?.find((candidate) => candidate.name === name)?.value;
}

/** Each emoji with its count, then on a line of its own how many people. */
export function reactionsOf(card: APIEmbed): string | undefined {
  const tally = card.fields?.find(({ name }) => name.endsWith(" reacted"));
  if (!tally) return undefined;
  return `${tally.value.replace("\u200b", "")}\n${tally.name}`.trim();
}

/** What the card says its message answers. */
export function quoteIn(card: APIEmbed): string | undefined {
  return /^-# Replying to Ana: (.*)$/m.exec(card.description ?? "")?.[1];
}

/** Starts the bot, or starts it again. */
export let start = () => {};

/** Starts every test in an empty server, and lets nothing fail unseen. */
export function useHighlightScene(listen: (client: Client) => void = () => {}) {
  start = () => {
    const channels = { cache, fetch: fetchChannel };
    client = Object.assign(new EventEmitter(), { channels });
    listen(client as unknown as Client);
    client.emit(Events.ClientReady);
  };

  beforeEach(() => {
    messageId = String(Number(messageId) + 1);
    db.reset();
    running.length = 0;
    cache.clear();
    fetchChannel.mockReset().mockImplementation(async (id: string) => {
      const known = cache.get(id);
      if (!known) throw refusal("UnknownChannel");
      return known;
    });
    grantHighlightBonus.mockReset();
    syncReactionsToMongo.mockReset();
    highlights.send.mockReset().mockResolvedValue({ id: "900" });
    highlights.edit.mockReset();
    highlights.delete.mockReset();
    highlights.fetch.mockReset();
    for (const level of ["log", "warn", "error"] as const) {
      vi.spyOn(console, level)
        .mockReset()
        .mockImplementation(() => {});
    }
    start();
  });

  afterEach(async () => {
    await settle();
    expect(console.error).not.toHaveBeenCalled();
  });
}
