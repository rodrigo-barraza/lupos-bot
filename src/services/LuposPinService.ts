// ============================================================
// Lupos's pin — the one message he keeps pinned in a server
// ============================================================
// Anybody who can post in the conversation's channel may ask him to pin
// a message of it (pin_discord_message) or to take his pin down
// (unpin_discord_message). He holds ONE pin per server, whichever
// channel it is in: a new one takes the old one down first.
//
// Mongo keeps the pins that MAY be his, so a restart forgets nothing:
// the new one is written beside the old one before either is touched,
// and once Discord answered only the one that stands is left. Every
// request first asks Discord's own list which of them still stand, by
// the message and the time it was pinned. So a crash or a lost answer
// leaves nothing the next request cannot settle, and a message somebody
// else pinned, or pinned again, is never taken down.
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
  findGuildChannel,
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
import { canRead } from "#root/services/discord/ChannelVisibility.ts";
import { errorMessage, isRefusal } from "#root/services/discord/errors.ts";
import { withLentContent } from "#root/services/discord/LentMessages.ts";
import { visibleWords } from "#root/services/discord/MessageWords.ts";
import { isClosed, isGone } from "#root/services/discord/ReadErrors.ts";
import { isMessageContentWithheld } from "#root/wrappers/DiscordWrapper.ts";
import { KeyedQueue } from "#root/utilities/KeyedQueue.ts";
import {
  LUPOS_PINS_COLLECTION,
  PIN_CLOCK_TOLERANCE_MS,
  PIN_COOLDOWN_MS,
} from "#root/constants/DiscordActionConstants.ts";

/** A pin he asked Discord for. */
interface LuposPin {
  channelId: string;
  messageId: string;
  requestedAt: Date;
  /** Discord's own time for it; null until Discord's list showed it. */
  pinnedAt: Date | null;
}

export interface LuposPinsDocument {
  /** The guild's id. */
  _id: string;
  pins: LuposPin[];
}

/** A pin of his that is up, and where. */
interface StandingPin {
  pin: LuposPin;
  channel: GuildTextBasedChannel;
}

const BOT_PIN_PERMISSIONS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.ReadMessageHistory,
  PermissionFlagsBits.PinMessages,
];

const pinCooldown = new CooldownWindow(PIN_COOLDOWN_MS); // per guild
/** Two requests of one server must not both find no pin of his. */
const guildQueue = new KeyedQueue();

/** Test hook: forget the cooldown. */
export function resetPinCooldown(): void {
  pinCooldown.reset();
}

/** Discord did not say whether it was done: the wait counts all the same. */
class UnansweredError extends ActionError {
  constructor(cause: unknown) {
    super(
      502,
      "Discord didn't answer, so Lupos can't tell whether his pin moved. Check the channel's pins before asking again.",
    );
    this.cause = cause;
  }
}

const isPinnedByOther = () =>
  new ActionError(409, "Somebody already pinned that message.");
/** Said also when he has a pin the requester can't see. */
const hasNoPin = () =>
  new ActionError(
    404,
    "Lupos has no pin to take down for you here. He only takes down his own, never one somebody else pinned.",
  );
const cannotPinNow = () =>
  new ActionError(
    403,
    "Lupos can't pin that for you right now. A moderator can ask him to.",
  );

// ─── What Mongo keeps ─────────────────────────────────────────────────

function collection(): Collection<LuposPinsDocument> {
  return MongoService.getDb("local").collection<LuposPinsDocument>(
    LUPOS_PINS_COLLECTION,
  );
}

async function readPins(guildId: string): Promise<LuposPin[]> {
  return (await collection().findOne({ _id: guildId }))?.pins ?? [];
}

async function writePins(guildId: string, pins: LuposPin[]): Promise<void> {
  await collection().updateOne(
    { _id: guildId },
    { $set: { pins } },
    { upsert: true },
  );
}

/** Leaves only what stands. Failing costs the next request a look. */
async function settlePins(guildId: string, pins: LuposPin[]): Promise<void> {
  await writePins(guildId, pins).catch((error: unknown) =>
    console.warn(
      `📌 [LuposPinService] Pins of ${guildId} not settled: ${errorMessage(error)}`,
    ),
  );
}

// ─── What Discord lists ───────────────────────────────────────────────

/**
 * When Discord lists this pin of his as made, or null when it is down. A
 * message pinned at another time than his was pinned again by somebody.
 * Where he never learnt the time, his is the one made as he asked.
 */
async function findListedPin(
  channel: GuildTextBasedChannel,
  { messageId, requestedAt, pinnedAt }: LuposPin,
): Promise<Date | null> {
  const tolerance = pinnedAt ? 0 : PIN_CLOCK_TOLERANCE_MS;
  const expected = (pinnedAt ?? requestedAt).getTime();
  const earliest = expected - tolerance;
  let before = expected + tolerance + 1;
  for (;;) {
    const { items, hasMore } = await channel.messages.fetchPins({ before });
    const listed = items.find(({ message }) => message.id === messageId);
    if (listed) {
      return listed.pinnedTimestamp >= earliest
        ? new Date(listed.pinnedTimestamp)
        : null;
    }
    // Newest first: what follows was pinned before it.
    const oldest = items.at(-1)?.pinnedTimestamp;
    if (!hasMore || oldest === undefined || oldest < earliest) return null;
    before = oldest;
  }
}

/**
 * Which of the pins still stand. `hidden` is thrown for one the requester
 * cannot read, so that nothing about it is said.
 */
async function findStandingPins(
  { guild, channel: here, requester }: ActionContext,
  bot: GuildMember,
  pins: LuposPin[],
  hidden: () => ActionError,
): Promise<StandingPin[]> {
  const standing: StandingPin[] = [];
  for (const pin of pins) {
    const channel = await findGuildChannel(guild, pin.channelId).catch(
      (error: unknown) => {
        throw isClosed(error) ? hidden() : error;
      },
    );
    if (!channel?.isTextBased()) continue;
    const isVisible = channel.id === here.id || canRead(channel, requester);
    // Without these Discord lists no pins, which would read as "down".
    if (!channel.permissionsFor(bot)?.has(BOT_PIN_PERMISSIONS)) {
      if (!isVisible) throw hidden();
      assertBotCan(channel, bot, BOT_PIN_PERMISSIONS, "move his own pin");
    }
    const pinnedAt = await findListedPin(channel, pin);
    if (!pinnedAt) continue;
    if (!isVisible) throw hidden();
    standing.push({ pin: { ...pin, pinnedAt }, channel });
  }
  return standing;
}

// ─── The message to pin ───────────────────────────────────────────────

/** Read afresh, so that `pinned` and the words are what Discord has now. */
async function fetchPinTarget(
  channel: GuildTextBasedChannel,
  messageId: string,
): Promise<Message> {
  try {
    return await channel.messages.fetch({ message: messageId, force: true });
  } catch (error: unknown) {
    if (!isGone(error)) throw error;
    throw new ActionError(404, "That message isn't in this channel.");
  }
}

function assertPinnable(message: Message): void {
  if (message.system) {
    throw new ActionError(
      400,
      "That's one of Discord's own notices — those can't be pinned.",
    );
  }
  const readable = withLentContent(message);
  if (isMessageContentWithheld(readable)) {
    throw new ActionError(
      400,
      "Lupos can't read that message, so he won't pin it blind. Right-click it → Apps → \"Show Lupos\", then ask again.",
    );
  }
  assertClean(visibleWords(readable));
}

// ─── Moving the pin ───────────────────────────────────────────────────

/** An archived thread takes no changes: it is opened while `action` runs. */
async function withThreadsOpen<Result>(
  standing: StandingPin[],
  reason: string,
  action: () => Promise<Result>,
): Promise<Result> {
  const reopened = [];
  try {
    for (const { channel } of standing) {
      if (!channel.isThread() || !channel.archived) continue;
      await channel.setArchived(false, reason);
      reopened.push(channel);
    }
    return await action();
  } finally {
    for (const thread of reopened) {
      await thread.setArchived(true, reason).catch((error: unknown) => {
        console.warn(
          `📌 [LuposPinService] Thread ${thread.id} stays open: ${errorMessage(error)}`,
        );
      });
    }
  }
}

async function takeDown(
  standing: StandingPin[],
  reason: string,
): Promise<void> {
  for (const { pin, channel } of standing) {
    try {
      await channel.messages.unpin(pin.messageId, reason);
    } catch (error: unknown) {
      if (isGone(error)) continue;
      throw isRefusal(error) ? error : new UnansweredError(error);
    }
  }
}

/** Pins it, and learns the time Discord gave it. */
async function putUp(
  channel: GuildTextBasedChannel,
  pin: LuposPin,
  reason: string,
): Promise<LuposPin> {
  let unanswered: unknown;
  try {
    await channel.messages.pin(pin.messageId, reason);
  } catch (error: unknown) {
    if (isRefusal(error)) throw error;
    unanswered = error;
  }
  const pinnedAt = await findListedPin(channel, pin).catch(() => null);
  if (unanswered && !pinnedAt) throw new UnansweredError(unanswered);
  return { ...pin, pinnedAt };
}

const newPin = (channelId: string, messageId: string): LuposPin => ({
  channelId,
  messageId,
  requestedAt: new Date(),
  pinnedAt: null,
});

/**
 * Discord refused the new pin after the old one came down: put the old one
 * back, unless it may not be pinned any more, and say how it stands.
 */
async function restorePin(
  guildId: string,
  refusal: unknown,
  { pin, channel }: StandingPin,
  reason: string,
): Promise<ActionError> {
  let outcome = "The pin he had before is back up.";
  try {
    assertPinnable(await fetchPinTarget(channel, pin.messageId));
    const again = newPin(pin.channelId, pin.messageId);
    await writePins(guildId, [again]);
    await settlePins(guildId, [await putUp(channel, again, reason)]);
  } catch (error: unknown) {
    console.error(
      `📌 [LuposPinService] Earlier pin not restored: ${errorMessage(error)}`,
    );
    outcome = "The pin he had before is down, and he couldn't put it back.";
  }
  const mapped = mapDiscordError(refusal);
  return new ActionError(
    mapped?.status ?? 400,
    `${mapped?.body.error ?? "Discord refused the pin."} ${outcome}`,
  );
}

async function swapPin(
  guildId: string,
  channel: GuildTextBasedChannel,
  messageId: string,
  standing: StandingPin[],
  reason: string,
): Promise<void> {
  const next = newPin(channel.id, messageId);
  const before = standing.map(({ pin }) => pin);
  await writePins(guildId, [...before, next]);
  await withThreadsOpen(standing, reason, async () => {
    try {
      await takeDown(standing, reason);
    } catch (error: unknown) {
      if (isRefusal(error)) await settlePins(guildId, before);
      throw error;
    }
    try {
      await settlePins(guildId, [await putUp(channel, next, reason)]);
    } catch (error: unknown) {
      const [previous] = standing;
      if (!previous || !isRefusal(error)) throw error;
      throw await restorePin(guildId, error, previous, reason);
    }
  });
}

/**
 * One change per server in the window; whoever may pin for themselves is
 * not held to it. A change Discord did not answer for counts.
 */
async function runPaced(
  guild: Guild,
  channel: GuildTextBasedChannel,
  requester: GuildMember,
  change: () => Promise<void>,
): Promise<void> {
  const permissions = channel.permissionsFor(requester);
  if (permissions?.has(PermissionFlagsBits.PinMessages)) return change();
  const unanswered = await withCooldown(
    pinCooldown,
    guild.id,
    (wait) =>
      `Lupos already moved his pin in this server in the last 10 minutes — he can move it again in ${wait}.`,
    () =>
      change().catch((error: unknown) => {
        if (error instanceof UnansweredError) return error;
        throw error;
      }),
  );
  if (unanswered) throw unanswered;
}

// ─── Pin ──────────────────────────────────────────────────────────────

interface PinResult extends Record<string, unknown> {
  messageId: string;
  url: string;
  replacedPrevious: boolean;
  unchanged?: true;
}

async function pinInTurn(
  context: ActionContext,
  bot: GuildMember,
  messageId: string,
): Promise<PinResult> {
  const { guild, channel, requester } = context;
  const target = await fetchPinTarget(channel, messageId);
  const { url } = target;
  const pins = await readPins(guild.id);
  if (target.pinned) {
    const own = pins.find((pin) => pin.messageId === messageId);
    if (!own || !(await findListedPin(channel, own))) throw isPinnedByOther();
    return { messageId, url, replacedPrevious: false, unchanged: true };
  }
  assertPinnable(target);

  const standing = await findStandingPins(context, bot, pins, cannotPinNow);
  await runPaced(guild, channel, requester, () =>
    swapPin(guild.id, channel, messageId, standing, auditReason(requester)),
  );
  console.log(
    `📌 [LuposPinService] Pinned ${messageId} in #${channel.name} for ${requester.user.username}`,
  );
  return { messageId, url, replacedPrevious: standing.length > 0 };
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
  context: ActionContext,
  bot: GuildMember,
): Promise<{ unpinned: true }> {
  const { guild, requester } = context;
  const pins = await readPins(guild.id);
  const standing = await findStandingPins(context, bot, pins, hasNoPin);
  if (!standing.length) throw hasNoPin();
  const reason = auditReason(requester);
  await runPaced(guild, standing[0].channel, requester, () =>
    withThreadsOpen(standing, reason, () => takeDown(standing, reason)),
  );
  await settlePins(guild.id, []);
  console.log(
    `📌 [LuposPinService] Unpinned ${standing[0].pin.messageId} for ${requester.user.username}`,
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
