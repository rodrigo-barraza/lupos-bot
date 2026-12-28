// ============================================================
// Lupos's pin — the one message he keeps pinned in a server
// ============================================================
// Anybody who can post in the conversation's channel may ask him to pin
// a message of it (pin_discord_message) or to take his pin down
// (unpin_discord_message). He holds ONE pin per server, whichever
// channel it is in: a new one takes the old one down first.
//
// The slot is in Mongo, so a restart does not forget the old pin. It is
// written BEFORE Discord is asked to pin, and read as "he may have
// pinned this then", never as proof: before anything is taken down,
// Discord's own list says whether that pin still stands. So a crash or
// a lost answer at any step leaves nothing the next request cannot
// settle, and a message somebody else pinned is never unpinned.
// ============================================================

import { PermissionFlagsBits } from "discord.js";
import type {
  Client,
  Guild,
  GuildMember,
  GuildTextBasedChannel,
  Message,
} from "discord.js";
import type { Collection } from "mongodb";
import MongoService from "#root/services/MongoService.ts";
import {
  ActionError,
  CooldownWindow,
  assertBotCan,
  assertClean,
  assertRequesterCan,
  auditReason,
  mapDiscordError,
  readSnowflake,
  resolveActionContext,
  resolveBotMember,
  withCooldown,
} from "#root/services/discord/AgentActionGuards.ts";
import type {
  ActionBody,
  ActionContext,
} from "#root/services/discord/AgentActionGuards.ts";
import { errorMessage } from "#root/services/discord/errors.ts";
import { withLentContent } from "#root/services/discord/LentMessages.ts";
import { isMessageContentWithheld } from "#root/wrappers/DiscordWrapper.ts";
import { KeyedQueue } from "#root/utilities/KeyedQueue.ts";
import {
  LUPOS_PINS_COLLECTION,
  PIN_CLOCK_TOLERANCE_MS,
  PIN_COOLDOWN_MS,
} from "#root/constants/DiscordActionConstants.ts";

/** The slot of one server. */
export interface LuposPinDocument {
  /** The guild's id. */
  _id: string;
  channelId: string;
  messageId: string;
  /** Who asked for it: they may take it down without waiting. */
  requesterUserId: string;
  /** When Lupos asked Discord to pin it. */
  pinnedAt: Date;
}

const UNKNOWN_CHANNEL = 10003;
const UNKNOWN_MESSAGE = 10008;

const BOT_PIN_PERMISSIONS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.ReadMessageHistory,
  PermissionFlagsBits.PinMessages,
];

const pinCooldown = new CooldownWindow(PIN_COOLDOWN_MS); // per guild
/** Two requests of one server must not both find the slot free. */
const guildQueue = new KeyedQueue();

/** Test hook: forget the cooldown. */
export function resetPinCooldown(): void {
  pinCooldown.reset();
}

const cooldownRefusal = (wait: string) =>
  `Lupos already moved his pin in this server in the last 10 minutes — he can move it again in ${wait}.`;

function slots(): Collection<LuposPinDocument> {
  return MongoService.getDb("local").collection<LuposPinDocument>(
    LUPOS_PINS_COLLECTION,
  );
}

async function writeSlot({ _id, ...slot }: LuposPinDocument): Promise<void> {
  await slots().updateOne({ _id }, { $set: slot }, { upsert: true });
}

function hasDiscordCode(error: unknown, code: number): boolean {
  return (error as { code?: unknown } | null)?.code === code;
}

/** A 4xx says it did not happen; a timeout or a 5xx says nothing. */
function isCertainlyRefused(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 400 && status < 500;
}

// ─── The message to pin ───────────────────────────────────────────────

function wordsOf(message: Message): string[] {
  return [message, ...(message.messageSnapshots?.values() ?? [])].flatMap(
    ({ content, embeds, poll }) => [
      content ?? "",
      ...(embeds ?? []).flatMap((embed) => [
        embed.title ?? "",
        embed.description ?? "",
        ...(embed.fields ?? []).flatMap(({ name, value }) => [name, value]),
      ]),
      poll?.question.text ?? "",
      ...(poll?.answers.map((answer) => answer.text ?? "") ?? []),
    ],
  );
}

/** Read afresh, so that `pinned` is what Discord says now. */
async function fetchPinTarget(
  channel: GuildTextBasedChannel,
  messageId: string,
): Promise<Message> {
  let message: Message;
  try {
    message = await channel.messages.fetch({ message: messageId, force: true });
  } catch (error: unknown) {
    if (!hasDiscordCode(error, UNKNOWN_MESSAGE)) throw error;
    throw new ActionError(404, "That message isn't in this channel.");
  }
  if (message.system) {
    throw new ActionError(
      400,
      "That's one of Discord's own notices — those can't be pinned.",
    );
  }
  return message;
}

function assertPinnableWords(message: Message): void {
  const readable = withLentContent(message);
  if (isMessageContentWithheld(readable)) {
    throw new ActionError(
      400,
      "Lupos can't read that message, so he won't pin it blind. Right-click it → Apps → \"Show Lupos\", then ask again.",
    );
  }
  assertClean(wordsOf(readable));
}

// ─── The pin he already has ───────────────────────────────────────────

/** The slot's channel, or null once it is deleted. */
async function fetchSlotChannel(
  guild: Guild,
  slot: LuposPinDocument,
): Promise<GuildTextBasedChannel | null> {
  try {
    const channel =
      guild.channels.cache.get(slot.channelId) ??
      (await guild.channels.fetch(slot.channelId));
    return channel?.isTextBased() ? channel : null;
  } catch (error: unknown) {
    if (hasDiscordCode(error, UNKNOWN_CHANNEL)) return null;
    throw error;
  }
}

/**
 * Whether the pin in the slot still stands and is his. The list is asked
 * for pins made up to just after his: one that was taken down is absent,
 * and so is one somebody pinned again later, which is theirs.
 */
async function isStillHisPin(
  channel: GuildTextBasedChannel,
  slot: LuposPinDocument,
): Promise<boolean> {
  const { items } = await channel.messages.fetchPins({
    before: slot.pinnedAt.getTime() + PIN_CLOCK_TOLERANCE_MS,
  });
  return items.some(({ message }) => message.id === slot.messageId);
}

/** The channel of his standing pin, or null when he has none. */
async function findStandingPin(
  guild: Guild,
  bot: GuildMember,
  slot: LuposPinDocument | null,
): Promise<GuildTextBasedChannel | null> {
  const channel = slot && (await fetchSlotChannel(guild, slot));
  if (!channel) return null;
  // Without these Discord lists no pins, which would read as "taken down".
  if (!channel.permissionsFor(bot)?.has(BOT_PIN_PERMISSIONS)) {
    throw new ActionError(
      403,
      "Lupos can't reach the pin he already has, and he keeps only one: a moderator has to give him back View Channel, Read Message History and Pin Messages where it is.",
    );
  }
  return (await isStillHisPin(channel, slot)) ? channel : null;
}

function canView(channel: GuildTextBasedChannel, member: GuildMember): boolean {
  return Boolean(
    channel.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel),
  );
}

async function takeDown(
  channel: GuildTextBasedChannel,
  messageId: string,
  reason: string,
): Promise<void> {
  // An archived thread takes no changes: it is opened for the moment.
  const reopened = channel.isThread() && channel.archived ? channel : null;
  if (reopened) await reopened.setArchived(false, reason);
  try {
    await channel.messages.unpin(messageId, reason);
  } catch (error: unknown) {
    if (!hasDiscordCode(error, UNKNOWN_MESSAGE)) throw error;
  } finally {
    await reopened?.setArchived(true, reason).catch((error: unknown) => {
      console.warn(
        `📌 [LuposPinService] Thread ${channel.id} stays open: ${errorMessage(error)}`,
      );
    });
  }
}

// ─── Pin ──────────────────────────────────────────────────────────────

interface StandingPin {
  slot: LuposPinDocument;
  channel: GuildTextBasedChannel;
}

/**
 * Discord refused the new pin after the old one came down: put the old one
 * back, and refuse in words that say how it stands.
 */
async function restorePin(
  refusal: unknown,
  previous: StandingPin | null,
  reason: string,
): Promise<never> {
  if (!previous) throw refusal;
  const why =
    mapDiscordError(refusal)?.body.error ?? "Discord refused the pin.";
  let outcome = "The pin he had before is back up.";
  try {
    await writeSlot({ ...previous.slot, pinnedAt: new Date() });
    await previous.channel.messages.pin(previous.slot.messageId, reason);
  } catch (error: unknown) {
    console.error(
      `📌 [LuposPinService] Earlier pin not restored: ${errorMessage(error)}`,
    );
    outcome = "The pin he had before is down, and he couldn't put it back.";
  }
  throw new ActionError(400, `${why} ${outcome}`);
}

async function swapPin(
  channel: GuildTextBasedChannel,
  slot: LuposPinDocument,
  previous: StandingPin | null,
  reason: string,
): Promise<void> {
  if (previous) {
    await takeDown(previous.channel, previous.slot.messageId, reason);
  }
  await writeSlot(slot);
  try {
    await channel.messages.pin(slot.messageId, reason);
  } catch (error: unknown) {
    if (isCertainlyRefused(error)) await restorePin(error, previous, reason);
    throw error;
  }
}

/** Whoever may pin for themselves is not held to the wait. */
function runPaced<Result>(
  guild: Guild,
  isExempt: boolean,
  action: () => Promise<Result>,
): Promise<Result> {
  return isExempt
    ? action()
    : withCooldown(pinCooldown, guild.id, cooldownRefusal, action);
}

function canPinThemselves(
  channel: GuildTextBasedChannel,
  requester: GuildMember,
): boolean {
  return Boolean(
    channel.permissionsFor(requester)?.has(PermissionFlagsBits.PinMessages),
  );
}

interface PinResult extends Record<string, unknown> {
  messageId: string;
  url: string;
  replacedPrevious: boolean;
  unchanged?: true;
}

async function pinInTurn(
  { guild, channel, requester }: ActionContext,
  bot: GuildMember,
  messageId: string,
): Promise<PinResult> {
  const target = await fetchPinTarget(channel, messageId);
  const slot = await slots().findOne({ _id: guild.id });
  if (target.pinned) {
    if (slot?.messageId !== messageId) {
      throw new ActionError(409, "Somebody already pinned that message.");
    }
    return {
      messageId,
      url: target.url,
      replacedPrevious: false,
      unchanged: true,
    };
  }
  assertPinnableWords(target);

  const standing = await findStandingPin(guild, bot, slot);
  if (standing && !canView(standing, requester)) {
    // Neither the place nor the message is said: the requester can't see it.
    throw new ActionError(
      403,
      "Lupos can't move his pin for you right now — a moderator can ask him to.",
    );
  }
  const previous = slot && standing ? { slot, channel: standing } : null;
  await runPaced(guild, canPinThemselves(channel, requester), () =>
    swapPin(
      channel,
      {
        _id: guild.id,
        channelId: channel.id,
        messageId,
        requesterUserId: requester.id,
        pinnedAt: new Date(),
      },
      previous,
      auditReason(requester),
    ),
  );
  console.log(
    `📌 [LuposPinService] Pinned ${messageId} in #${channel.name} for ${requester.user.username}${previous ? `, in place of ${previous.slot.messageId}` : ""}`,
  );
  return { messageId, url: target.url, replacedPrevious: previous !== null };
}

/**
 * Pins a message of the conversation's channel as Lupos's one pin in the
 * server, taking down the one he had. Whoever can post here may ask.
 */
export async function pinMessage(
  client: Client,
  body: ActionBody,
): Promise<PinResult> {
  const messageId = readSnowflake(body.messageId, "messageId");
  const context = await resolveActionContext(client, body);
  const { guild, channel, requester } = context;
  if (channel.isVoiceBased()) {
    throw new ActionError(400, "Voice channel chats don't have pins.");
  }
  assertRequesterCan(
    channel,
    requester,
    [PermissionFlagsBits.ReadMessageHistory],
    "ask Lupos to pin messages",
  );
  const bot = await resolveBotMember(guild);
  assertBotCan(channel, bot, BOT_PIN_PERMISSIONS, "pin messages");
  return guildQueue.run(guild.id, () => pinInTurn(context, bot, messageId));
}

// ─── Unpin ────────────────────────────────────────────────────────────

async function unpinInTurn(
  { guild, channel, requester }: ActionContext,
  bot: GuildMember,
): Promise<{ unpinned: true }> {
  const slot = await slots().findOne({ _id: guild.id });
  const standing = await findStandingPin(guild, bot, slot);
  if (!slot || !standing || !canView(standing, requester)) {
    throw new ActionError(
      404,
      "Lupos has no pin up that you can see. He only takes down his own, never one somebody else pinned.",
    );
  }
  const isExempt =
    slot.requesterUserId === requester.id ||
    canPinThemselves(standing, requester);
  await runPaced(guild, isExempt, () =>
    takeDown(standing, slot.messageId, auditReason(requester)),
  );
  await slots().deleteOne({ _id: guild.id });
  console.log(
    `📌 [LuposPinService] Unpinned ${slot.messageId} for ${requester.user.username}, asked in #${channel.name}`,
  );
  return { unpinned: true };
}

/** Takes down Lupos's own pin in this server, and nobody else's. */
export async function unpinMessage(
  client: Client,
  body: ActionBody,
): Promise<{ unpinned: true }> {
  const context = await resolveActionContext(client, body);
  assertRequesterCan(context.channel, context.requester, [], "ask Lupos that");
  const bot = await resolveBotMember(context.guild);
  return guildQueue.run(context.guild.id, () => unpinInTurn(context, bot));
}
