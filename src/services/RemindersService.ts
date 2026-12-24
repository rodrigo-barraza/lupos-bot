// ============================================================
// Reminders — "remind me in 2 hours to …", kept in Mongo
// ============================================================
// The agent's schedule/list/cancel_discord_reminder tools land here via
// tools-service → GuildRoutes. A reminder always belongs to the person
// who asked (`requesterUserId`) and fires in the channel the
// conversation happened in, pinging only them — or, when they named one
// other member (`pingUserId`: "ping @kvz in an hour to …"), only that
// member, signed with the asker's name. The pinged member can list and
// cancel what was aimed at them, and at most
// REMINDER_MAX_PENDING_PER_TARGET such reminders wait on one person.
//
// Delivery (RemindersJob, every 30 s) claims one due reminder at a time
// with an atomic findOneAndUpdate, so overlapping ticks never send the
// same reminder twice. Reminders are in Mongo, so a restart loses
// nothing: whatever fell due while Lupos was down goes out on the first
// tick, marked late. A claim whose delivery never finished (the process
// died mid-send) expires after REMINDER_CLAIM_TTL_MS and is retried. A
// send that ended without Discord's answer may have been posted: a retry
// finds that out first, and rather gives up than pings someone twice.
// ============================================================

import { randomBytes, randomUUID } from "node:crypto";
import {
  PermissionFlagsBits,
  RESTJSONErrorCodes,
  SnowflakeUtil,
} from "discord.js";
import type {
  Client,
  Guild,
  GuildMember,
  GuildTextBasedChannel,
  Message,
} from "discord.js";
import type { Collection } from "mongodb";
import MongoService from "#root/services/MongoService.ts";
import { errorMessage, isRefusal } from "#root/services/discord/errors.ts";
import {
  ActionError,
  assertBotCan,
  assertClean,
  assertRequesterCan,
  assertScope,
  fetchMember,
  readOptionalSnowflake,
  readSnowflake,
  readText,
  resolveActionContext,
  resolveBotMember,
  sendPermissionFor,
} from "#root/services/discord/AgentActionGuards.ts";
import type { ActionBody } from "#root/services/discord/AgentActionGuards.ts";
import {
  DISCORD_PAGE_SIZE,
  REMINDERS_COLLECTION,
  REMINDER_CLAIM_TTL_MS,
  REMINDER_DELAY_MINUTES_MAX,
  REMINDER_DELAY_MINUTES_MIN,
  REMINDER_DELIVERIES_PER_TICK,
  REMINDER_LATE_AFTER_MS,
  REMINDER_MAX_DELIVERY_ATTEMPTS,
  REMINDER_MAX_PENDING_PER_GUILD,
  REMINDER_MAX_PENDING_PER_TARGET,
  REMINDER_MAX_PENDING_PER_USER,
  REMINDER_TEXT_MAX_LENGTH,
} from "#root/constants/DiscordActionConstants.ts";

export type ReminderStatus = "pending" | "sent" | "cancelled" | "failed";

export interface ReminderDocument {
  id: string;
  guildId: string;
  channelId: string;
  /** The requester, who owns it — and whom it pings, unless `targetUserId`. */
  userId: string;
  /**
   * The one other member it pings instead of the requester. Absent on
   * reminders set before 2026-09-25; null = the requester's own.
   */
  targetUserId?: string | null;
  text: string;
  dueAt: Date;
  createdAt: Date;
  status: ReminderStatus;
  sentAt: Date | null;
  cancelledAt: Date | null;
  failedAt: Date | null;
  /** Set while a delivery tick owns the reminder. */
  claimedAt: Date | null;
  claimToken: string | null;
  /**
   * When the first send whose outcome is unknown began. Absent when nothing
   * can be in the channel: no send began, or Discord refused it.
   */
  sendStartedAt?: Date;
  /** The Discord message it went out as. */
  sentMessageId?: string;
  /** Deliveries begun, counted when claimed: one that died mid-send counts. */
  attempts: number;
  lastError: string | null;
}

/** What the agent sees of a reminder. */
export interface PublicReminder {
  id: string;
  dueAt: string;
  text: string;
  channelId: string;
  /** Who it pings when it goes off. */
  pingUserId: string;
  /** Who asked for it. */
  setByUserId: string;
}

/** A reminder as it stands in the channel. */
interface ReminderPost {
  messageId: string;
  sentAt: Date;
}

export interface DeliverySummary {
  sent: number;
  failed: number;
  retrying: number;
}

const MINUTE_MS = 60_000;
const MAX_AHEAD_MS = REMINDER_DELAY_MINUTES_MAX * MINUTE_MS;
/** How often a claim is renewed while its send is pending. */
const CLAIM_RENEWAL_MS = MINUTE_MS;
/** Discord remembers a nonce for "the past few minutes"; this is within. */
const NONCE_HOLDS_MS = 2 * MINUTE_MS;
/** How far this machine's clock may run ahead of Discord's. */
const CLOCK_SKEW_MS = 10_000;
/** ISO 8601 date-time WITH an offset — the bot runs in America/Los_Angeles,
 * so an offset-less time would silently mean Pacific. */
const ISO_WITH_OFFSET =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;

// ─── Collection ───────────────────────────────────────────────────────

let indexesEnsured = false;

function collection(): Collection<ReminderDocument> {
  const reminders = MongoService.getDb("local").collection<ReminderDocument>(
    REMINDERS_COLLECTION,
  );
  if (!indexesEnsured) {
    indexesEnsured = true;
    ensureIndexes(reminders).catch((error: unknown) =>
      console.error("Failed to ensure Reminders indexes:", error),
    );
  }
  return reminders;
}

/**
 * `id` is unique only where it exists: the collection name was used by a
 * long-retired reminders job whose documents have no `id`.
 */
async function ensureIndexes(
  reminders: Collection<ReminderDocument>,
): Promise<void> {
  await reminders.createIndex(
    { id: 1 },
    { unique: true, partialFilterExpression: { id: { $type: "string" } } },
  );
  await reminders.createIndex({ status: 1, dueAt: 1 });
  await reminders.createIndex({ guildId: 1, status: 1, userId: 1 });
  await reminders.createIndex({ guildId: 1, status: 1, targetUserId: 1 });
}

/** Test hook: the next collection() call re-ensures indexes. */
export function resetRemindersIndexState(): void {
  indexesEnsured = false;
}

/** Whom the reminder pings: the named member, else the requester. */
function pingedUserId(reminder: Pick<ReminderDocument, "userId" | "targetUserId">): string {
  return reminder.targetUserId ?? reminder.userId;
}

export function toPublicReminder(reminder: ReminderDocument): PublicReminder {
  return {
    id: reminder.id,
    dueAt: reminder.dueAt.toISOString(),
    text: reminder.text,
    channelId: reminder.channelId,
    pingUserId: pingedUserId(reminder),
    setByUserId: reminder.userId,
  };
}

// ─── Per-guild lock (keeps the pending caps exact) ─────────────────────

const guildLocks = new Map<string, Promise<unknown>>();

/** Runs `task` after every earlier task for `guildId` has settled. */
async function withGuildLock<Result>(
  guildId: string,
  task: () => Promise<Result>,
): Promise<Result> {
  const previous = guildLocks.get(guildId) ?? Promise.resolve();
  const run = previous.then(task);
  const settled = run.catch(() => undefined);
  guildLocks.set(guildId, settled);
  try {
    return await run;
  } finally {
    if (guildLocks.get(guildId) === settled) guildLocks.delete(guildId);
  }
}

// ─── Schedule ─────────────────────────────────────────────────────────

function isPresent(value: unknown): boolean {
  return value !== undefined && value !== null && value !== "";
}

/** `delayMinutes` (1–43200) OR `dueAt` (ISO 8601, 1 min–30 days ahead). */
export function readDueAt(body: ActionBody, nowMs: number): Date {
  const hasDelay = isPresent(body.delayMinutes);
  const hasDueAt = isPresent(body.dueAt);
  if (hasDelay && hasDueAt) {
    throw new ActionError(400, "Give either delayMinutes or dueAt, not both.");
  }
  if (!hasDelay && !hasDueAt) {
    throw new ActionError(
      400,
      `Give delayMinutes (${REMINDER_DELAY_MINUTES_MIN}–${REMINDER_DELAY_MINUTES_MAX}) or dueAt (an ISO 8601 time 1 minute to 30 days ahead).`,
    );
  }

  if (hasDelay) {
    const minutes =
      typeof body.delayMinutes === "number" ||
      typeof body.delayMinutes === "string"
        ? Number(body.delayMinutes)
        : NaN;
    if (
      !Number.isFinite(minutes) ||
      minutes < REMINDER_DELAY_MINUTES_MIN ||
      minutes > REMINDER_DELAY_MINUTES_MAX
    ) {
      throw new ActionError(
        400,
        `delayMinutes must be between ${REMINDER_DELAY_MINUTES_MIN} and ${REMINDER_DELAY_MINUTES_MAX} (30 days).`,
      );
    }
    return new Date(nowMs + Math.round(minutes * MINUTE_MS));
  }

  const raw = body.dueAt;
  const dueAtMs =
    typeof raw === "string" && ISO_WITH_OFFSET.test(raw.trim())
      ? Date.parse(raw.trim())
      : NaN;
  if (Number.isNaN(dueAtMs)) {
    throw new ActionError(
      400,
      "dueAt must be an ISO 8601 time with a timezone offset, e.g. 2026-09-23T17:00:00Z or 2026-09-23T10:00:00-07:00.",
    );
  }
  const aheadMs = dueAtMs - nowMs;
  if (aheadMs < MINUTE_MS) {
    throw new ActionError(
      400,
      `dueAt must be at least 1 minute from now (now is ${new Date(nowMs).toISOString()}).`,
    );
  }
  if (aheadMs > MAX_AHEAD_MS) {
    throw new ActionError(400, "dueAt can be at most 30 days from now.");
  }
  return new Date(dueAtMs);
}

function newReminderId(): string {
  return randomBytes(4).toString("hex");
}

/**
 * The member a reminder should ping instead of the requester: a person
 * (not a bot) in this guild who can see the channel it will fire in —
 * otherwise the ping never reaches them.
 */
async function resolveReminderTarget(
  guild: Guild,
  channel: GuildTextBasedChannel,
  targetUserId: string,
): Promise<GuildMember> {
  const target = await fetchMember(guild, targetUserId);
  if (!target) {
    throw new ActionError(404, "That person isn't in this server.");
  }
  if (target.user.bot) {
    throw new ActionError(400, "Reminders ping people, not bots.");
  }
  if (!channel.permissionsFor(target)?.has(PermissionFlagsBits.ViewChannel)) {
    throw new ActionError(
      403,
      `${target.user.username} can't see #${channel.name}, so a reminder here would never reach them.`,
    );
  }
  return target;
}

/**
 * Schedules a reminder in the conversation's channel for the requester,
 * or for one other member (`pingUserId`). The requester and Lupos must
 * be able to post there; ≤5 pending per requester per guild, ≤3 aimed
 * at any one member by others, and ≤100 per guild.
 */
export async function createReminder(
  client: Client,
  body: ActionBody,
  nowMs = Date.now(),
): Promise<{ reminder: PublicReminder }> {
  const text = readText(body.text, "text", REMINDER_TEXT_MAX_LENGTH);
  const dueAt = readDueAt(body, nowMs);
  const pingUserId = readOptionalSnowflake(body.pingUserId, "pingUserId");

  const { guild, channel, requester } = await resolveActionContext(client, body);
  assertRequesterCan(channel, requester, [], "set reminders");
  // Naming yourself is just a reminder of your own.
  const target =
    pingUserId && pingUserId !== requester.id
      ? await resolveReminderTarget(guild, channel, pingUserId)
      : null;
  const bot = await resolveBotMember(guild);
  assertBotCan(
    channel,
    bot,
    [PermissionFlagsBits.ViewChannel, sendPermissionFor(channel)],
    "post reminders",
  );
  assertClean([text]);

  const reminders = collection();
  return withGuildLock(guild.id, async () => {
    const [userPending, guildPending, targetPending] = await Promise.all([
      reminders.countDocuments({
        guildId: guild.id,
        userId: requester.id,
        status: "pending",
      }),
      reminders.countDocuments({ guildId: guild.id, status: "pending" }),
      target
        ? reminders.countDocuments({
            guildId: guild.id,
            targetUserId: target.id,
            status: "pending",
          })
        : Promise.resolve(0),
    ]);
    if (userPending >= REMINDER_MAX_PENDING_PER_USER) {
      throw new ActionError(
        429,
        `You already have ${REMINDER_MAX_PENDING_PER_USER} reminders pending in this server — cancel one or wait for one to go off.`,
      );
    }
    if (guildPending >= REMINDER_MAX_PENDING_PER_GUILD) {
      throw new ActionError(
        429,
        `This server already has ${REMINDER_MAX_PENDING_PER_GUILD} reminders pending — try again after some go off.`,
      );
    }
    if (target && targetPending >= REMINDER_MAX_PENDING_PER_TARGET) {
      throw new ActionError(
        429,
        `${target.user.username} already has ${REMINDER_MAX_PENDING_PER_TARGET} reminders from other people pending in this server — wait for one to go off.`,
      );
    }

    const document: ReminderDocument = {
      id: newReminderId(),
      guildId: guild.id,
      channelId: channel.id,
      userId: requester.id,
      targetUserId: target?.id ?? null,
      text,
      dueAt,
      createdAt: new Date(nowMs),
      status: "pending",
      sentAt: null,
      cancelledAt: null,
      failedAt: null,
      claimedAt: null,
      claimToken: null,
      attempts: 0,
      lastError: null,
    };
    // Eight hex chars collide rarely; the unique index catches it.
    for (let attempt = 0; ; attempt++) {
      try {
        await reminders.insertOne({ ...document });
        break;
      } catch (error: unknown) {
        if ((error as { code?: number }).code !== 11000 || attempt >= 2) {
          throw error;
        }
        document.id = newReminderId();
      }
    }
    const forWhom = target
      ? `${target.user.username} (by ${requester.user.username})`
      : requester.user.username;
    console.log(
      `⏰ [RemindersService] Reminder ${document.id} set for ${forWhom} in #${channel.name}, due ${dueAt.toISOString()}`,
    );
    return { reminder: toPublicReminder(document) };
  });
}

/** Resolves `guildId` (defaulting to `scopeGuildId`) and the requester. */
function readOwner(body: ActionBody): { guildId: string; userId: string } {
  const guildId = readSnowflake(body.guildId ?? body.scopeGuildId, "guildId");
  assertScope(guildId, body.scopeGuildId);
  const userId = readSnowflake(body.requesterUserId, "requesterUserId");
  return { guildId, userId };
}

/** Reminders the requester set, or that someone set to ping them. */
function mineOrAimedAtMe(userId: string) {
  return { $or: [{ userId }, { targetUserId: userId }] };
}

/**
 * The requester's pending reminders in this guild, soonest first — the
 * ones they set and the ones others set to ping them.
 */
export async function listReminders(
  body: ActionBody,
): Promise<{ reminders: PublicReminder[] }> {
  const { guildId, userId } = readOwner(body);
  const pending = await collection()
    .find({ guildId, status: "pending", ...mineOrAimedAtMe(userId) })
    .sort({ dueAt: 1 })
    .limit(REMINDER_MAX_PENDING_PER_GUILD)
    .toArray();
  return { reminders: pending.map(toPublicReminder) };
}

/** Matches reminders no delivery tick owns, a claim that died included. */
function unclaimed(nowMs: number) {
  return {
    $or: [
      { claimedAt: null },
      { claimedAt: { $lt: new Date(nowMs - REMINDER_CLAIM_TTL_MS) } },
    ],
  };
}

const FINISHED_PHRASES: Record<ReminderStatus, string> = {
  // Only a claimed one is ever refused while pending.
  pending: "is being delivered right now, so it is too late to cancel",
  sent: "already went off",
  cancelled: "was already cancelled",
  failed: "already failed to deliver",
};

/**
 * Cancels a pending reminder the requester set, or one someone else set
 * to ping them.
 */
export async function cancelReminder(
  body: ActionBody,
  nowMs = Date.now(),
): Promise<{ reminder: PublicReminder & { status: ReminderStatus } }> {
  const { guildId, userId } = readOwner(body);
  const reminderId = readText(body.reminderId, "reminderId", 64);

  const reminders = collection();
  const cancelled = await reminders.findOneAndUpdate(
    {
      id: reminderId,
      guildId,
      status: "pending",
      $and: [mineOrAimedAtMe(userId), unclaimed(nowMs)],
    },
    {
      $set: {
        status: "cancelled",
        cancelledAt: new Date(nowMs),
        claimedAt: null,
        claimToken: null,
      },
    },
    { returnDocument: "after" },
  );
  if (!cancelled) {
    // Only the requester's own reminders (or ones aimed at them) are ever
    // described — anyone else's id reads exactly like one that does not
    // exist.
    const own = await reminders.findOne({
      id: reminderId,
      guildId,
      ...mineOrAimedAtMe(userId),
    });
    if (own) {
      throw new ActionError(409, `That reminder ${FINISHED_PHRASES[own.status]}.`);
    }
    throw new ActionError(
      404,
      "You have no reminder with that id in this server — list your reminders to see their ids.",
    );
  }
  console.log(
    `⏰ [RemindersService] Reminder ${cancelled.id} cancelled by ${userId === cancelled.userId ? "its owner" : "the member it pings"} ${userId}`,
  );
  return { reminder: { ...toPublicReminder(cancelled), status: "cancelled" } };
}

// ─── Delivery ─────────────────────────────────────────────────────────

/**
 * `⏰ <@user> text` — signed with the requester when it pings someone
 * else, and with a late note when it went out well after its time (the
 * bot was down, or Discord was failing). Only the pinged user is in
 * `allowedMentions`, so the signature names the requester silently.
 */
export function formatReminderMessage(
  reminder: Pick<ReminderDocument, "userId" | "targetUserId" | "text" | "dueAt">,
  nowMs: number,
): string {
  const lines = [`⏰ <@${pingedUserId(reminder)}> ${reminder.text}`];
  if (reminder.targetUserId) {
    lines.push(`-# Reminder from <@${reminder.userId}>`);
  }
  if (nowMs - reminder.dueAt.getTime() > REMINDER_LATE_AFTER_MS) {
    const dueUnixSeconds = Math.floor(reminder.dueAt.getTime() / 1000);
    lines.push(`-# Sorry, this is late — it was due <t:${dueUnixSeconds}:R>.`);
  }
  return lines.join("\n");
}

/**
 * Atomically takes the most overdue unclaimed reminder (or a stale
 * claim), skipping `excludeIds` (already tried this tick) and those out of
 * attempts. Taking it counts as an attempt, so a reminder whose delivery
 * never gets recorded still runs out of them.
 */
async function claimNextDue(
  nowMs: number,
  excludeIds: readonly string[],
): Promise<ReminderDocument | null> {
  return collection().findOneAndUpdate(
    {
      status: "pending",
      dueAt: { $lte: new Date(nowMs) },
      attempts: { $lt: REMINDER_MAX_DELIVERY_ATTEMPTS },
      ...(excludeIds.length > 0 ? { id: { $nin: [...excludeIds] } } : {}),
      ...unclaimed(nowMs),
    },
    {
      $set: { claimedAt: new Date(nowMs), claimToken: randomUUID() },
      $inc: { attempts: 1 },
    },
    { sort: { dueAt: 1 }, returnDocument: "after" },
  );
}

/** Whether the reminder is still this delivery's; its claim starts anew. */
async function keepClaim(
  reminder: ReminderDocument,
  nowMs: number,
  changes: Partial<ReminderDocument> = {},
): Promise<boolean> {
  const kept = await collection().findOneAndUpdate(
    { id: reminder.id, claimToken: reminder.claimToken, status: "pending" },
    { $set: { claimedAt: new Date(nowMs), ...changes } },
  );
  return kept !== null;
}

/**
 * Close the reminders whose every attempt died before it was recorded:
 * nothing claims them any more, and they would stay pending for good.
 */
async function failExhausted(nowMs: number): Promise<number> {
  const { modifiedCount } = await collection().updateMany(
    {
      status: "pending",
      attempts: { $gte: REMINDER_MAX_DELIVERY_ATTEMPTS },
      ...unclaimed(nowMs),
    },
    {
      $set: {
        status: "failed",
        failedAt: new Date(nowMs),
        lastError: "Every delivery attempt was cut short.",
        claimedAt: null,
        claimToken: null,
      },
    },
  );
  return modifiedCount;
}

/**
 * Reminders that are in the channel but not yet stored as sent, by id.
 * While the database refuses that write, this keeps them from going out
 * again when their claim expires.
 */
const postedUnrecorded = new Map<
  string,
  ReminderPost & { claimToken: string | null }
>();

async function recordSent(id: string): Promise<void> {
  const posted = postedUnrecorded.get(id);
  if (!posted) return;
  await collection().updateOne(
    { id, claimToken: posted.claimToken },
    {
      $set: {
        status: "sent",
        sentAt: posted.sentAt,
        sentMessageId: posted.messageId,
        claimedAt: null,
        claimToken: null,
      },
    },
  );
  postedUnrecorded.delete(id);
}

// Discord's own answers that retrying cannot fix. A bare 403 or 404 is not
// one: a proxy or an outage page answers with those too.
const PERMANENT_SEND_CODES = new Set<unknown>([
  RESTJSONErrorCodes.UnknownChannel,
  RESTJSONErrorCodes.UnknownGuild,
  RESTJSONErrorCodes.UnknownUser,
  RESTJSONErrorCodes.MissingAccess,
  RESTJSONErrorCodes.MissingPermissions,
]);

function errorCode(error: unknown): unknown {
  return (error as { code?: unknown })?.code;
}

async function markFailed(
  reminder: ReminderDocument,
  reason: string,
  nowMs: number,
): Promise<"failed"> {
  await collection().updateOne(
    { id: reminder.id, claimToken: reminder.claimToken },
    {
      $set: {
        status: "failed",
        failedAt: new Date(nowMs),
        lastError: reason,
        claimedAt: null,
        claimToken: null,
      },
    },
  );
  console.warn(
    `⏰ [RemindersService] Reminder ${reminder.id} failed: ${reason}`,
  );
  return "failed";
}

/** The channel, or null when Discord says there is no such channel. */
async function fetchChannel(guild: Guild, channelId: string) {
  try {
    return await guild.channels.fetch(channelId);
  } catch (error: unknown) {
    if (errorCode(error) === RESTJSONErrorCodes.UnknownChannel) return null;
    throw error;
  }
}

/**
 * Whether only the channel's history can tell if an earlier attempt posted
 * the reminder. Sooner after it, a second send with its nonce settles that.
 */
function needsHistory(reminder: ReminderDocument, nowMs: number): boolean {
  const { sendStartedAt } = reminder;
  return !!sendStartedAt && nowMs - sendStartedAt.getTime() >= NONCE_HOLDS_MS;
}

/**
 * Where to post, or why this reminder can never be delivered. Throws when
 * Discord could not be asked: that says nothing about the channel.
 */
async function resolveDeliveryChannel(
  client: Client,
  reminder: ReminderDocument,
  nowMs: number,
): Promise<GuildTextBasedChannel | string> {
  const guild = client.guilds.cache.get(reminder.guildId);
  if (!guild) return "Lupos is no longer in that server.";
  const channel =
    guild.channels.cache.get(reminder.channelId) ??
    (await fetchChannel(guild, reminder.channelId));
  if (!channel || !channel.isTextBased() || !channel.isSendable()) {
    return "The channel no longer exists.";
  }
  const me = guild.members.me ?? (await guild.members.fetchMe());
  const permissions = channel.permissionsFor(me);
  if (
    !permissions?.has([
      PermissionFlagsBits.ViewChannel,
      sendPermissionFor(channel),
    ])
  ) {
    return "Lupos can no longer post in that channel.";
  }
  // Without it Discord lists no messages, which looks like none was posted.
  if (
    needsHistory(reminder, nowMs) &&
    !permissions.has(PermissionFlagsBits.ReadMessageHistory)
  ) {
    return "Lupos could not check whether it was already posted.";
  }
  return channel;
}

/** Discord answers a second send of the same nonce with the first post. */
function nonceOf(reminder: ReminderDocument): string {
  return `reminder-${reminder.id}`;
}

/** The first of these posts that is not another reminder's, by record. */
async function firstUnowned(
  posts: Message[],
  reminder: ReminderDocument,
): Promise<Message | undefined> {
  if (posts.length === 0) return undefined;
  const owners = await collection()
    .find({
      guildId: reminder.guildId,
      sentMessageId: { $in: posts.map((post) => post.id) },
    })
    .toArray();
  const owned = new Set(owners.map((owner) => owner.sentMessageId));
  return posts.find((post) => !owned.has(post.id));
}

/** One page of the channel after a message, newest first. */
async function readHistory(channel: GuildTextBasedChannel, after: string) {
  try {
    return await channel.messages.fetch({ after, limit: DISCORD_PAGE_SIZE });
  } catch (error: unknown) {
    // Without Discord's code: a refusal to read is not one to post.
    throw new Error(
      `Could not look for an earlier post: ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

/**
 * The post an earlier attempt left in the channel, or null. Two reminders
 * can read the same: a post no reminder is recorded with goes to the one
 * that asks first, and the other finds none and is posted.
 */
async function findEarlierPost(
  client: Client,
  channel: GuildTextBasedChannel,
  reminder: ReminderDocument,
  sinceMs: number,
): Promise<ReminderPost | null> {
  // With and without the late note, which depends on when it was sent.
  const contents = [reminder.dueAt.getTime(), Infinity].map((sentMs) =>
    formatReminderMessage(reminder, sentMs),
  );
  let after = SnowflakeUtil.generate({
    timestamp: sinceMs - CLOCK_SKEW_MS,
  }).toString();
  for (;;) {
    const page = await readHistory(channel, after);
    const candidates = page.filter(
      (message) =>
        message.author.id === client.user?.id &&
        // Known only for a post this process saw arrive.
        (message.nonce
          ? message.nonce === nonceOf(reminder)
          : contents.includes(message.content)),
    );
    const post = await firstUnowned([...candidates.values()], reminder);
    if (post) return { messageId: post.id, sentAt: post.createdAt };
    // Newest first, so the next page starts after this one's first.
    const newestId = page.firstKey();
    if (!newestId || page.size < DISCORD_PAGE_SIZE) return null;
    after = newestId;
  }
}

/**
 * Send the reminder, keeping its claim for as long as that takes: Discord
 * can hold a request back for minutes, and a claim that ran out would let
 * it be cancelled, or taken again, while it still goes out.
 */
async function sendWhileClaimed(
  channel: GuildTextBasedChannel,
  reminder: ReminderDocument,
  clock: () => number,
): Promise<ReminderPost> {
  const renewal = setInterval(() => {
    keepClaim(reminder, clock()).catch((error: unknown) =>
      console.error(
        `⏰ [RemindersService] Claim on reminder ${reminder.id} not renewed:`,
        error,
      ),
    );
  }, CLAIM_RENEWAL_MS);
  renewal.unref();
  try {
    const { id } = await channel.send({
      content: formatReminderMessage(reminder, clock()),
      allowedMentions: { users: [pingedUserId(reminder)] },
      nonce: nonceOf(reminder),
      enforceNonce: true,
    });
    return { messageId: id, sentAt: new Date(clock()) };
  } finally {
    clearInterval(renewal);
  }
}

/** The reminder's one post, or null when it is no longer ours to post. */
async function postOnce(
  client: Client,
  channel: GuildTextBasedChannel,
  reminder: ReminderDocument,
  clock: () => number,
): Promise<ReminderPost | null> {
  const { sendStartedAt } = reminder;
  if (sendStartedAt && needsHistory(reminder, clock())) {
    const post = await findEarlierPost(
      client,
      channel,
      reminder,
      sendStartedAt.getTime(),
    );
    if (post) return post;
  }
  const nowMs = clock();
  const isOurs = await keepClaim(reminder, nowMs, {
    sendStartedAt: sendStartedAt ?? new Date(nowMs),
  });
  return isOurs ? sendWhileClaimed(channel, reminder, clock) : null;
}

/** Null when the reminder stopped being this delivery's before the send. */
async function deliverReminder(
  client: Client,
  reminder: ReminderDocument,
  clock: () => number,
): Promise<keyof DeliverySummary | null> {
  let target: GuildTextBasedChannel | string;
  let post: ReminderPost | null = null;
  try {
    target = await resolveDeliveryChannel(client, reminder, clock());
    if (typeof target !== "string") {
      post = await postOnce(client, target, reminder, clock);
    }
  } catch (error: unknown) {
    const reason = (error as Error)?.message ?? String(error);
    const { attempts } = reminder;
    if (
      PERMANENT_SEND_CODES.has(errorCode(error)) ||
      attempts >= REMINDER_MAX_DELIVERY_ATTEMPTS
    ) {
      return markFailed(reminder, reason, clock());
    }
    // Transient — release the claim; the next tick tries again. A refusal
    // settles this attempt's send, not that of an earlier one.
    const isUnposted = isRefusal(error) && !reminder.sendStartedAt;
    await collection().updateOne(
      { id: reminder.id, claimToken: reminder.claimToken },
      {
        $set: { claimedAt: null, claimToken: null, lastError: reason },
        ...(isUnposted ? { $unset: { sendStartedAt: "" } } : {}),
      },
    );
    console.warn(
      `⏰ [RemindersService] Reminder ${reminder.id} send failed (attempt ${attempts}/${REMINDER_MAX_DELIVERY_ATTEMPTS}), retrying: ${reason}`,
    );
    return "retrying";
  }
  if (typeof target === "string") return markFailed(reminder, target, clock());
  if (!post) return null;

  postedUnrecorded.set(reminder.id, {
    ...post,
    claimToken: reminder.claimToken,
  });
  await recordSent(reminder.id);
  return "sent";
}

/**
 * Delivers up to REMINDER_DELIVERIES_PER_TICK due reminders, most
 * overdue first. Each is claimed atomically before it is sent, so two
 * overlapping calls never deliver the same reminder.
 */
export async function deliverDueReminders(
  client: Client,
  nowMs = Date.now(),
): Promise<DeliverySummary> {
  const summary: DeliverySummary = { sent: 0, failed: 0, retrying: 0 };
  // A tick can take minutes when Discord is slow, and a claim stamped with
  // the tick's start would be old before its send began.
  const startedAt = Date.now();
  const clock = () => nowMs + (Date.now() - startedAt);
  // Before anything is claimed: if the database is still refusing, nothing
  // more is posted that could not be recorded either.
  for (const id of postedUnrecorded.keys()) await recordSent(id);
  summary.failed += await failExhausted(clock());
  // A transient failure releases its claim; don't re-take it this tick.
  const retrying: string[] = [];
  for (let index = 0; index < REMINDER_DELIVERIES_PER_TICK; index++) {
    const reminder = await claimNextDue(clock(), retrying);
    if (!reminder) break;
    const outcome = await deliverReminder(client, reminder, clock);
    if (!outcome) continue;
    summary[outcome]++;
    if (outcome === "retrying") retrying.push(reminder.id);
  }
  return summary;
}

const RemindersService = {
  createReminder,
  listReminders,
  cancelReminder,
  deliverDueReminders,
  formatReminderMessage,
  readDueAt,
};

export default RemindersService;
