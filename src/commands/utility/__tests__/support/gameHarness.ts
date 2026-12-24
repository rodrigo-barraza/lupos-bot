// ============================================================
// gameHarness — the gold games' real handlers, offline
// ============================================================
// Discord objects whose collectors, tokens and messages fail the way real
// ones do, over walletMongo's wallets. A test file mocks MongoService with
// `mongoServiceMock` and drives the games by clicking.
// ============================================================

import { EventEmitter } from "node:events";
import {
  ChannelType,
  DiscordAPIError,
  Events,
  RESTJSONErrorCodes,
} from "discord.js";
import type { ChatInputCommandInteraction, Client, Guild } from "discord.js";
import { vi } from "vitest";
import { collection, resetMongo } from "./walletMongo.ts";
import type { Document } from "./walletMongo.ts";

export {
  collection,
  failCommit,
  hello,
  mongoServiceMock,
} from "./walletMongo.ts";

export const CHANNEL_ID = "900000000000000002";
export const BOT_ID = "900000000000000003";

let nextId = 1000;
const newId = () => String(nextId++);

/** Each test's own: the games remember per guild what is going on. */
let guildId = "";

/** How many of the next calls Discord refuses, per kind of call. */
export const discordFailures = {
  edit: 0,
  update: 0,
  followUp: 0,
  send: 0,
  sendAnswer: 0,
  editReply: 0,
  timeout: 0,
};

/** What discord.js throws when Discord says no. */
export const refusal = (code: number) =>
  new DiscordAPIError({ code, message: "" }, code, 404, "PATCH", "", {});

function discordCall(kind: keyof typeof discordFailures) {
  if (discordFailures[kind] <= 0) return;
  discordFailures[kind]--;
  throw new Error(`Discord refused ${kind}`);
}

/** How long Discord takes to answer these calls; Infinity for never. */
export const discordDelays = new Map<"react" | "deferUpdate", number>();

const discordAnswers = async (kind: "react" | "deferUpdate") => {
  const ms = discordDelays.get(kind);
  if (!ms) return;
  await new Promise<void>((resolve) => {
    if (ms < Infinity) setTimeout(resolve, ms);
  });
};

// ─── Collectors ───────────────────────────────────────────────────────

interface CollectorOptions {
  time?: number;
  idle?: number;
  filter?: (item: unknown) => boolean;
}

class FakeCollector extends EventEmitter {
  ended = false;
  options: CollectorOptions;
  #timer?: ReturnType<typeof setTimeout>;

  constructor(options: CollectorOptions) {
    super();
    this.options = options;
    if (options.time) {
      this.#timer = setTimeout(() => this.stop("time"), options.time);
    }
    this.#touch();
  }

  #touch() {
    if (!this.options.idle) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.stop("idle"), this.options.idle);
  }

  collect(item: unknown) {
    if (this.ended || this.options.filter?.(item) === false) return;
    this.#touch();
    this.emit("collect", item);
  }

  stop(reason = "user") {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.#timer);
    this.emit("end", new Map(), reason);
  }
}

// ─── Messages ─────────────────────────────────────────────────────────

interface EmbedLike {
  data: {
    title?: string;
    description?: string;
    fields?: { name: string; value: string }[];
  };
}

interface Payload {
  content?: string;
  embeds?: EmbedLike[];
  components?: { components: { data: { custom_id?: string } }[] }[];
  allowedMentions?: { users?: string[] };
  ephemeral?: boolean;
  nonce?: string;
}

/** Everything posted, in order. */
export const posted: FakeMessage[] = [];
export const lastPosted = () => posted.at(-1)!;

const FIELD_VALUE_LIMIT = 1024;

function refuseTooLong({ content, embeds }: Payload) {
  if ((content ?? "").length > 2000) throw new Error("content too long");
  for (const { data } of embeds ?? []) {
    for (const { value } of data.fields ?? []) {
      if (value.length > FIELD_VALUE_LIMIT) throw new Error("field too long");
    }
  }
}

export class FakeMessage {
  id = newId();
  content = "";
  embeds: EmbedLike[] = [];
  components: NonNullable<Payload["components"]> = [];
  allowedMentions?: Payload["allowedMentions"];
  channel: FakeChannel;
  deleted = false;
  collectors: FakeCollector[] = [];

  constructor(payload: Payload, channel: FakeChannel) {
    refuseTooLong(payload);
    Object.assign(this, payload);
    this.components = payload.components ?? [];
    this.channel = channel;
    posted.push(this);
  }

  async edit(changes: Payload) {
    if (!this.channel.isCached) throw new Error("ChannelNotCached");
    if (this.deleted) throw refusal(RESTJSONErrorCodes.UnknownMessage);
    discordCall("edit");
    refuseTooLong(changes);
    return Object.assign(this, changes);
  }

  get client() {
    return this.channel.client;
  }

  #vanish() {
    this.deleted = true;
    for (const collector of this.collectors) collector.stop("messageDelete");
  }

  async delete() {
    this.#vanish();
    this.client.emit(Events.MessageDelete, this);
  }

  /** A moderator deletes it together with others. */
  purge() {
    this.#vanish();
    this.client.emit(Events.MessageBulkDelete, new Map([[this.id, this]]));
  }

  createMessageComponentCollector(options: CollectorOptions) {
    const collector = new FakeCollector(options);
    this.collectors.push(collector);
    return collector;
  }
}

// ─── Channels and Members ─────────────────────────────────────────────

/** The bot's own client: who it is, and what the gateway tells it. */
class FakeClient extends EventEmitter {
  user = { id: BOT_ID };
  channels = { fetch: async (_id: string): Promise<unknown> => null };
}

export class FakeChannel {
  id: string;
  client: FakeClient;
  type = ChannelType.GuildText;
  /** Whether @everyone can read it. */
  isPublic: boolean;
  /** An archived thread is not, and discord.js edits nothing in it then. */
  isCached = true;
  /** The messages by the nonce they were sent with. */
  #sent = new Map<string, FakeMessage>();
  collectors: FakeCollector[] = [];
  /** Who wrote the channel's latest messages. */
  talkers: FakeMember[] = [];

  constructor(id: string, isPublic: boolean, client: FakeClient) {
    this.id = id;
    this.isPublic = isPublic;
    this.client = client;
  }

  isTextBased = () => true;
  isThread = () => false;
  toString = () => `<#${this.id}>`;
  permissionsFor = () => ({ has: () => this.isPublic });

  messages = {
    fetch: async (wanted: string | { limit: number }) => {
      if (typeof wanted !== "string") {
        return new Map(
          this.talkers.map((member) => [
            newId(),
            { author: member.user, member },
          ]),
        );
      }
      const message = posted.find(
        ({ id, deleted }) => id === wanted && !deleted,
      );
      if (!message) throw new Error("Unknown Message");
      return message;
    },
  };

  async send(payload: Payload) {
    discordCall("send");
    const { nonce, ...said } = payload;
    const message = this.#sent.get(nonce ?? "") ?? new FakeMessage(said, this);
    if (nonce) this.#sent.set(nonce, message);
    // Discord posted it, and its answer never arrives.
    discordCall("sendAnswer");
    return message;
  }

  createMessageCollector(options: CollectorOptions) {
    const collector = new FakeCollector(options);
    this.collectors.push(collector);
    return collector;
  }

  /** `member` writes in the channel. */
  say(member: FakeMember, content: string) {
    const message = {
      author: member.user,
      content,
      react: () => discordAnswers("react"),
    };
    for (const collector of this.collectors) collector.collect(message);
  }
}

export class FakeMember {
  id: string;
  displayName: string;
  moderatable = true;
  guild: FakeGuild;
  communicationDisabledUntilTimestamp: number | null = null;
  /** Every timeout asked for; null lifts one. */
  timeouts: (number | null)[] = [];

  constructor(id: string, guild: FakeGuild) {
    this.id = id;
    this.displayName = `name-${id}`;
    this.guild = guild;
  }

  get user() {
    return {
      id: this.id,
      username: this.displayName,
      tag: this.displayName,
      bot: this.id === BOT_ID,
      toString: () => `<@${this.id}>`,
      displayAvatarURL: () => "https://example.com/avatar.png",
    };
  }

  get communicationDisabledUntil() {
    const until = this.communicationDisabledUntilTimestamp;
    return until ? new Date(until) : null;
  }

  displayAvatarURL() {
    return "https://example.com/server-avatar.png";
  }

  async timeout(duration: number | null) {
    discordCall("timeout");
    this.timeouts.push(duration);
    this.communicationDisabledUntilTimestamp = duration
      ? Date.now() + duration
      : null;
    return this;
  }

  /** What a moderator does: the bot has no record of it. */
  timeOutByModerator(duration: number) {
    this.communicationDisabledUntilTimestamp = Date.now() + duration;
    return this.communicationDisabledUntilTimestamp;
  }
}

export class FakeGuild {
  id = guildId;
  ownerId = "1";
  createdTimestamp = Date.now() - 1000;
  client = new FakeClient();
  roles = { everyone: {} };
  channel = new FakeChannel(CHANNEL_ID, true, this.client);
  #members = new Map<string, FakeMember>();

  constructor() {
    this.client.channels.fetch = async () => {
      this.channel.isCached = true;
      return this.channel;
    };
  }

  channels = {
    cache: new Map([[CHANNEL_ID, this.channel]]),
    fetch: async () => this.channel,
  };

  members = {
    cache: this.#members,
    me: { permissions: { has: () => true } },
    fetch: async (wanted: string | { user: string }) => {
      const id = typeof wanted === "string" ? wanted : wanted.user;
      const member = this.#members.get(id);
      if (!member) throw new Error("Unknown Member");
      return member;
    },
  };

  join(id: string) {
    const member = new FakeMember(id, this);
    this.#members.set(id, member);
    return member;
  }

  addChannel(id: string, isPublic: boolean) {
    this.channels.cache.set(id, new FakeChannel(id, isPublic, this.client));
  }

  /** The guild and the client as the bot's own code takes them. */
  asGuild = () => this as unknown as Guild;
  asClient = () =>
    ({
      user: this.client.user,
      guilds: { fetch: async () => this, cache: new Map([[this.id, this]]) },
    }) as unknown as Client;
}

// ─── Commands and Clicks ──────────────────────────────────────────────

interface CommandOptions {
  /** The command's own name, for what is kept by it. */
  name?: string;
  integers?: Record<string, number>;
  users?: Record<string, FakeMember>;
  subcommand?: string;
}

/**
 * Runs a slash command as `member`. Resolves with its reply; `onReply` sees
 * the message as soon as it is posted.
 */
export async function runCommand(
  execute: (interaction: ChatInputCommandInteraction) => Promise<unknown>,
  member: FakeMember,
  options: CommandOptions = {},
): Promise<FakeMessage> {
  const { guild } = member;
  let reply: FakeMessage | null = null;
  const editReply = async (payload: Payload) => {
    discordCall("editReply");
    if (reply) return reply.edit(payload);
    reply = new FakeMessage(payload, guild.channel);
    return reply;
  };
  const command = {
    id: newId(),
    commandName: options.name,
    guild,
    guildId: guild.id,
    channelId: guild.channel.id,
    get channel() {
      return guild.channel.isCached ? guild.channel : null;
    },
    user: member.user,
    member,
    client: guild.client,
    options: {
      getInteger: (name: string) => options.integers?.[name] ?? null,
      getUser: (name: string) => options.users?.[name]?.user ?? null,
      getMember: (name: string) => options.users?.[name] ?? null,
      getSubcommand: () => options.subcommand,
    },
    deferReply: async () => {},
    editReply,
    reply: editReply,
  };
  await execute(command as unknown as ChatInputCommandInteraction);
  if (!reply) throw new Error("the command did not reply");
  return reply;
}

/** How long Discord waits for the first answer to a click. */
const ANSWER_MS = 3_000;

/**
 * Clicks the button whose custom id contains `button`. Returns what the
 * clicker alone was told, or null when nothing listens any more.
 */
export function click(
  member: FakeMember,
  message: FakeMessage,
  button: string,
) {
  const listening = message.collectors.findLast(({ ended }) => !ended);
  if (!listening) return null;
  const customId = message.components
    .flatMap((row) => row.components)
    .map(({ data }) => data.custom_id)
    .find((id) => id?.includes(button));
  if (!customId) throw new Error(`no ${button} button on: ${message.content}`);
  const { guild } = member;
  const answers: string[] = [];
  const answer = (payload: Payload) => answers.push(payload.content ?? "");
  const clickedAt = Date.now();
  let isAnswered = false;
  /** Discord takes one first answer; the click learns of it afterwards. */
  const acknowledge = () => {
    if (isAnswered) {
      throw new Error("Interaction has already been acknowledged.");
    }
    if (Date.now() - clickedAt > ANSWER_MS) {
      throw new Error("Unknown interaction");
    }
    isAnswered = true;
  };
  const interaction = {
    id: newId(),
    guild,
    guildId: guild.id,
    channelId: guild.channel.id,
    channel: guild.channel,
    client: guild.client,
    message,
    member,
    user: member.user,
    customId,
    replied: false,
    deferred: false,
    async reply(payload: Payload) {
      acknowledge();
      answer(payload);
      await Promise.resolve();
      interaction.replied = true;
    },
    async update(payload: Payload) {
      discordCall("update");
      acknowledge();
      await message.edit(payload);
      interaction.replied = true;
    },
    async deferUpdate() {
      acknowledge();
      await discordAnswers("deferUpdate");
      interaction.deferred = true;
    },
    async followUp(payload: Payload) {
      if (!interaction.replied && !interaction.deferred) {
        throw new Error("The interaction has not been sent or deferred.");
      }
      if (payload.ephemeral) return void answer(payload);
      discordCall("followUp");
      return new FakeMessage(payload, guild.channel);
    },
  };
  listening.collect(interaction);
  return answers;
}

// ─── Gold ─────────────────────────────────────────────────────────────

export function wallet(userId: string): Document | undefined {
  return collection("GoldWallets").documents.find(
    (document) => document.userId === userId,
  );
}

export const balance = (userId: string): number => wallet(userId)?.balance ?? 0;

export function giveWallet(userId: string, gold: number, extra: Document = {}) {
  collection("GoldWallets").documents.push({
    userId,
    guildId,
    balance: gold,
    lifetimeEarned: 0,
    dailyStreak: 0,
    bestDailyStreak: 0,
    createdAt: 0,
    updatedAt: 0,
    ...extra,
  });
}

export function openHolds(): Document[] {
  return collection("GoldWallets").documents.flatMap(({ held = [] }) => held);
}

/** All gold there is: in balances and in holds. */
export function goldSupply(): number {
  const amounts = [
    ...collection("GoldWallets").documents.map((document) => document.balance),
    ...openHolds().map((hold) => hold.amount),
  ];
  return amounts.reduce((total: number, amount: number) => total + amount, 0);
}

/** The ledger's rows for one reason. */
export function ledger(reason: string): Document[] {
  return collection("GoldTransactions").documents.filter(
    (row) => row.reason === reason,
  );
}

// ─── Running ──────────────────────────────────────────────────────────

/** Lets everything that waits on nothing but promises finish. */
export const settle = () => vi.advanceTimersByTimeAsync(0);

/**
 * Runs `play` in an earlier process and ends that process: what it wrote
 * down stays, its timers and collectors are gone.
 */
export async function playBeforeRestart(play: () => Promise<unknown>) {
  vi.setSystemTime(Date.now() - 24 * 60 * 60_000);
  await play();
  for (const { collectors } of posted) {
    for (const collector of collectors) collector.removeAllListeners();
  }
  vi.clearAllTimers();
}

/** Makes the next Math.random calls return these, then a neutral 0.5. */
export function rigRandom(...values: number[]) {
  vi.spyOn(Math, "random").mockImplementation(() => values.shift() ?? 0.5);
}

/** A fresh guild: the bot, and three members with 100g each. */
export function startOver() {
  vi.useFakeTimers();
  vi.restoreAllMocks();
  for (const method of ["error", "warn", "log"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  resetMongo();
  posted.length = 0;
  discordDelays.clear();
  Object.assign(discordFailures, {
    edit: 0,
    update: 0,
    followUp: 0,
    send: 0,
    sendAnswer: 0,
    editReply: 0,
    timeout: 0,
  });
  guildId = `guild-${newId()}`;
  const guild = new FakeGuild();
  guild.join(BOT_ID);
  const [alice, bob, carol] = ["11", "12", "13"].map((id) => {
    giveWallet(id, 100);
    return guild.join(id);
  });
  return { guild, alice, bob, carol };
}
