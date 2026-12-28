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

import { AuditLogEvent, PermissionFlagsBits } from "discord.js";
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
import { historyPermissions } from "#root/services/discord/ArchivableChannels.ts";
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

const pinPermissions = (channel: GuildTextBasedChannel): bigint[] => [
  ...historyPermissions(channel),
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
  constructor(
    cause: unknown,
    message = "Discord didn't answer, so Lupos can't tell whether his pin moved. Check the channel's pins before asking again.",
  ) {
    super(502, message);
    this.cause = cause;
  }
}

const isPinnedByOther = () =>
  new ActionError(409, "Somebody already pinned that message.");
const isOfUnknownOwner = (guildId: string, pin: LuposPin) =>
  new ActionError(
    409,
    `Lupos can't tell whether this pin is his or somebody else's, so he leaves it alone: https://discord.com/channels/${guildId}/${pin.channelId}/${pin.messageId}. Once it is taken down by hand, ask again.`,
  );
/** Said also when he has a pin the requester can't see. */
const hasNoPin = () =>
  new ActionError(
    404,
    "Lupos has no pin to take down for you here. He only takes down his own, never one somebody else pinned.",
  );
/** Said of a pin in another channel, which others here may not see. */
const cannotPinNow = () =>
  new ActionError(
    403,
    "Lupos can't pin that for you right now. A moderator can ask him to, or look at what he may do in the server's channels.",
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
 * Whether Discord's audit log has him as the last to pin the message; null
 * when the log does not say, or he may not read it.
 */
async function hasPinnedLast(
  guild: Guild,
  bot: GuildMember,
  messageId: string,
): Promise<boolean | null> {
  try {
    const { entries } = await guild.fetchAuditLogs({
      type: AuditLogEvent.MessagePin,
      limit: 100,
    });
    const last = entries.find(({ extra }) => extra.messageId === messageId);
    return last ? last.executorId === bot.id : null;
  } catch (error: unknown) {
    if (isRefusal(error)) return null;
    throw error;
  }
}

/**
 * When this pin of his was made, or null when it is down or not his. One
 * whose time he never learnt may be somebody's who pinned the message
 * again right after, which only the audit log can tell: where it does not,
 * `unknown` is thrown, for forgetting the pin could leave him with two.
 */
async function findOwnPin(
  guild: Guild,
  bot: GuildMember,
  channel: GuildTextBasedChannel,
  pin: LuposPin,
  unknown: () => ActionError = () => isOfUnknownOwner(guild.id, pin),
): Promise<Date | null> {
  const pinnedAt = await findListedPin(channel, pin);
  if (!pinnedAt || pin.pinnedAt) return pinnedAt;
  const isHis = await hasPinnedLast(guild, bot, pin.messageId);
  if (isHis === null) throw unknown();
  return isHis ? pinnedAt : null;
}

interface Discretion {
  /** Thrown so that nothing is said about a pin. */
  hidden: () => ActionError;
  /** Whether trouble with a pin in another channel is told of. */
  isElsewhereTold: boolean;
}

/**
 * Which of the pins still stand. One the requester cannot read is hidden
 * from them always.
 */
async function findStandingPins(
  { guild, channel: here, requester }: ActionContext,
  bot: GuildMember,
  pins: LuposPin[],
  { hidden, isElsewhereTold }: Discretion,
): Promise<StandingPin[]> {
  const standing: StandingPin[] = [];
  for (const pin of pins) {
    const channel = await findGuildChannel(guild, pin.channelId).catch(
      (error: unknown) => {
        throw isClosed(error) ? hidden() : error;
      },
    );
    if (!channel?.isTextBased()) continue;
    const isHere = channel.id === here.id;
    const listing = historyPermissions(channel);
    const isVisible =
      canRead(channel, requester) ||
      // They speak in it, so a private thread has them as a member.
      (isHere && channel.permissionsFor(requester).has(listing));
    const isTold = isVisible && (isHere || isElsewhereTold);
    const assertHeCan = (permissions: bigint[], what: string) => {
      if (isTold) return assertBotCan(channel, bot, permissions, what);
      if (channel.permissionsFor(bot)?.has(permissions)) return;
      console.warn(
        `📌 [LuposPinService] Lacks the permissions to ${what} in #${channel.name}`,
      );
      throw hidden();
    };
    // Without these Discord lists no pins, which would read as "down".
    assertHeCan(listing, "find his own pin");
    const pinnedAt = await findOwnPin(
      guild,
      bot,
      channel,
      pin,
      isTold ? undefined : hidden,
    );
    if (!pinnedAt) continue;
    if (!isVisible) throw hidden();
    assertHeCan(pinPermissions(channel), "move his own pin");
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
 * back. Null when it may not be pinned any more, or cannot be.
 */
async function restorePin(
  guildId: string,
  { pin, channel }: StandingPin,
  reason: string,
  isHere: boolean,
): Promise<LuposPin | null> {
  try {
    assertPinnable(await fetchPinTarget(channel, pin.messageId));
    const again = newPin(pin.channelId, pin.messageId);
    await writePins(guildId, [again]);
    return await putUp(channel, again, reason);
  } catch (error: unknown) {
    console.error(
      `📌 [LuposPinService] Earlier pin not restored: ${errorMessage(error)}`,
    );
    if (!(error instanceof UnansweredError)) return null;
    if (!isHere) throw error;
    throw new UnansweredError(
      error,
      "Discord refused that pin, then didn't answer whether the one Lupos had before is back up. Check the pins before asking again.",
    );
  }
}

/** The refusal, and how the pin he had before in this channel stands. */
function tellRefusal(refusal: unknown, isRestored: boolean): ActionError {
  const mapped = mapDiscordError(refusal);
  const outcome = isRestored
    ? "The pin he had before is back up."
    : "The pin he had before is down, and he couldn't put it back.";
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
  // What may be up as far as Discord answered.
  let left = before;
  try {
    await withThreadsOpen(standing, reason, async () => {
      await takeDown(standing, reason);
      left = [];
      try {
        left = [await putUp(channel, next, reason)];
      } catch (error: unknown) {
        const [previous] = standing;
        if (!previous || !isRefusal(error)) throw error;
        const isHere = previous.channel.id === channel.id;
        const restored = await restorePin(guildId, previous, reason, isHere);
        if (restored) left = [restored];
        throw isHere ? tellRefusal(error, restored !== null) : error;
      }
    });
  } catch (error: unknown) {
    // Without an answer Mongo keeps every pin that may be up.
    if (!(error instanceof UnansweredError)) await settlePins(guildId, left);
    throw error;
  }
  await settlePins(guildId, left);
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
  /** Whether a pin of his came down in this channel. */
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
    if (!own || !(await findOwnPin(guild, bot, channel, own))) {
      throw isPinnedByOther();
    }
    return { messageId, url, replacedPrevious: false, unchanged: true };
  }
  assertPinnable(target);

  const standing = await findStandingPins(context, bot, pins, {
    hidden: cannotPinNow,
    isElsewhereTold: false,
  });
  await runPaced(guild, channel, requester, () =>
    swapPin(guild.id, channel, messageId, standing, auditReason(requester)),
  );
  console.log(
    `📌 [LuposPinService] Pinned ${messageId} in #${channel.name} for ${requester.user.username}`,
  );
  // Others here may not see the channel of an old pin that was elsewhere.
  const replacedPrevious = standing.some(
    (old) => old.channel.id === channel.id,
  );
  return { messageId, url, replacedPrevious };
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
  assertBotCan(channel, bot, pinPermissions(channel), "pin messages");
  return guildQueue.run(guild.id, () => pinInTurn(context, bot, messageId));
}

// ─── Unpin ────────────────────────────────────────────────────────────

async function unpinInTurn(
  context: ActionContext,
  bot: GuildMember,
): Promise<{ unpinned: true }> {
  const { guild, requester } = context;
  const pins = await readPins(guild.id);
  const standing = await findStandingPins(context, bot, pins, {
    hidden: hasNoPin,
    isElsewhereTold: true,
  });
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
