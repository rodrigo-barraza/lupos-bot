/**
 * Silent activity gold: passive earnings for being present and engaged —
 * chatting (with length/attachment/link/first-howl bonuses), receiving
 * reactions, landing in #highlights, and hanging out in voice.
 *
 * All accrual is SILENT by design: never post to chat about it. Earnings
 * surface only through /gold balance and the wolf's balance tool.
 *
 * Every earn path is one transaction with its own receipt: the member's
 * counters of the day and the gold change together, so doubled listeners,
 * restarts and races never pay twice, and nothing unpaid is counted.
 * Amounts and caps live in goldMath.ts.
 */

import type { Client, Guild, GuildMember, Message, User } from "discord.js";
import type { ClientSession, Document } from "mongodb";
import { getMongoDb } from "../commandUtils.ts";
import utilities from "#root/utilities.ts";
import {
  GOLD_ACTIVITY_DAILY_COLLECTION,
  creditGold,
  userInfoFromMember,
} from "./goldRepository.ts";
import type { GoldMovement } from "./goldRepository.ts";
import { settleOnce } from "./goldTransaction.ts";
import {
  CHAT_ATTACHMENT_BONUS_GOLD,
  CHAT_GOLD_COOLDOWN_MS,
  CHAT_LINK_BONUS_GOLD,
  FIRST_HOWL_GOLD,
  HIGHLIGHT_BONUS_GOLD,
  REACTION_RECEIVED_DAILY_CAP,
  REACTION_RECEIVED_GOLD,
  VOICE_GOLD_DAILY_CAP,
  VOICE_GOLD_PER_MINUTE,
  VOICE_MIN_HUMANS,
  computeChatEarn,
  utcDay,
} from "./goldMath.ts";

export const VOICE_SWEEP_INTERVAL_MS = 60_000;

// ─── The Day's Counters ───────────────────────────────────────────────

interface Day {
  guildId: string;
  userId: string;
  day: string;
}

const activityCollection = () =>
  getMongoDb().collection<Document>(GOLD_ACTIVITY_DAILY_COLLECTION);

/** Zeroed counter fields for $setOnInsert, minus any being $inc'd. */
function insertDefaults(now: number, exclude: string[]) {
  const defaults: Record<string, number> = {
    createdAt: now,
    countedMessages: 0,
    chatEarned: 0,
    attachBonuses: 0,
    linkBonuses: 0,
    reactionEarned: 0,
    voiceEarned: 0,
    voiceMinutes: 0,
  };
  for (const key of exclude) delete defaults[key];
  return defaults;
}

/** Adds to a member's counters of the day, creating them on first touch. */
async function addToDay(
  session: ClientSession,
  day: Day,
  increments: Record<string, number>,
  fields: Record<string, number> = {},
) {
  const now = Date.now();
  await activityCollection().updateOne(
    day,
    {
      $inc: increments,
      $set: { updatedAt: now, ...fields },
      $setOnInsert: insertDefaults(now, Object.keys(increments)),
    },
    { session, upsert: true },
  );
}

/**
 * Pays for one activity, once per `key`, unless the member has earned the
 * day's `cap` of its counter already.
 */
function earnCapped(
  key: string,
  guildId: string,
  earned: GoldMovement,
  counter: "reactionEarned" | "voiceEarned",
  cap: number,
  alsoCounted: Record<string, number> = {},
) {
  const { userId, amount } = earned;
  const day = { guildId, userId, day: utcDay() };
  return settleOnce(key, async (session) => {
    const today = await activityCollection().findOne(day, { session });
    if ((today?.[counter] ?? 0) >= cap) return;
    await addToDay(session, day, { [counter]: amount, ...alsoCounted });
    await creditGold(session, guildId, earned);
  });
}

function logFailure(what: string) {
  return (error: unknown) =>
    console.error(
      `[activityGold] ${what} failed:`,
      utilities.errorMessage(error),
    );
}

// ─── Chat Earn ────────────────────────────────────────────────────────

const isCoolingDown = (today: Document | null, now: number) =>
  (today?.lastCountedAt ?? 0) > now - CHAT_GOLD_COOLDOWN_MS;

/** Counts one message and pays base + bonuses per computeChatEarn. */
function earnFromChat(message: Message, day: Day, now: number) {
  return settleOnce(`chat:${message.id}`, async (session) => {
    const today = await activityCollection().findOne(day, { session });
    // Another message of theirs was counted a moment ago.
    if (isCoolingDown(today, now)) return;
    const { total, base, attach, link, firstHowl } = computeChatEarn(
      {
        chatEarned: today?.chatEarned ?? 0,
        attachBonuses: today?.attachBonuses ?? 0,
        linkBonuses: today?.linkBonuses ?? 0,
        firstHowlPaid: Boolean(today?.firstHowlAt),
      },
      (message.cleanContent ?? message.content ?? "").length,
      message.attachments.size > 0 || message.stickers.size > 0,
      /https?:\/\//i.test(message.content ?? ""),
    );
    await addToDay(
      session,
      day,
      {
        countedMessages: 1,
        chatEarned: base,
        attachBonuses: attach > 0 ? 1 : 0,
        linkBonuses: link > 0 ? 1 : 0,
      },
      { lastCountedAt: now, ...(firstHowl > 0 ? { firstHowlAt: now } : {}) },
    );
    if (total <= 0) return;
    await creditGold(session, day.guildId, {
      userId: day.userId,
      amount: total,
      reason: "chat_activity",
      userInfo: userInfoFromMember(message.member, message.author),
      meta: { base, attach, link, firstHowl },
    });
  });
}

/**
 * Handles one guild message: at most one a minute is counted per member.
 * Called from the messageCreate listener — silent, never replies.
 */
async function handleChatMessage(message: Message) {
  const { guildId, author } = message;
  if (!guildId || author.bot || message.system) return;
  const now = Date.now();
  const day = { guildId, userId: author.id, day: utcDay(now) };
  try {
    // Most messages come within the cooldown: they need no transaction.
    if (isCoolingDown(await activityCollection().findOne(day), now)) return;
    await earnFromChat(message, day, now);
  } catch (error: unknown) {
    logFailure("Chat earn")(error);
  }
}

// ─── Reaction Earn ────────────────────────────────────────────────────

/**
 * Credits a message author when a NEW unique (non-self, non-bot) reactor
 * reacts, capped per author per day. Called from the reaction pipeline
 * after partials are fetched.
 */
async function handleReactionReceived(reaction: {
  message: Message;
  reactor: User;
}) {
  const { message, reactor } = reaction;
  const { guildId, author } = message;
  if (!guildId || !author || author.bot) return;
  if (reactor.bot || reactor.id === author.id) return;
  const pair = { messageId: message.id, reactorId: reactor.id };
  try {
    // Reactions paid without a receipt are in here for their first week.
    const credits = getMongoDb().collection("GoldReactionCredits");
    if (await credits.findOne(pair)) return;
    await earnCapped(
      `reaction:${message.id}:${reactor.id}`,
      guildId,
      {
        userId: author.id,
        amount: REACTION_RECEIVED_GOLD,
        reason: "reaction_received",
        userInfo: userInfoFromMember(message.member, author),
        meta: pair,
      },
      "reactionEarned",
      REACTION_RECEIVED_DAILY_CAP,
    );
  } catch (error: unknown) {
    logFailure("Reaction earn")(error);
  }
}

// ─── Highlight Bonus ──────────────────────────────────────────────────

/** One-time bonus when a message first reaches #highlights. */
async function grantHighlightBonus(message: Message) {
  const { guildId, author } = message;
  if (!guildId || !author || author.bot) return;
  await settleOnce(`highlight:${message.id}`, async (session) => {
    await creditGold(session, guildId, {
      userId: author.id,
      amount: HIGHLIGHT_BONUS_GOLD,
      reason: "highlight_bonus",
      userInfo: userInfoFromMember(message.member, author),
      meta: { messageId: message.id },
    });
  }).catch(logFailure("Highlight bonus"));
}

// ─── Voice Earn ───────────────────────────────────────────────────────

/** Undeafened humans outside the AFK channel, grouped by channel. */
function eligibleVoiceMembersByChannel(guild: Guild) {
  const byChannel = new Map<string, GuildMember[]>();
  for (const voiceState of guild.voiceStates.cache.values()) {
    const member = voiceState.member;
    const channelId = voiceState.channelId;
    if (!member || !channelId) continue;
    if (member.user.bot) continue;
    if (channelId === guild.afkChannelId) continue;
    if (voiceState.deaf) continue;
    const list = byChannel.get(channelId) ?? [];
    list.push(member);
    byChannel.set(channelId, list);
  }
  return byChannel;
}

/** Pays one member for one minute in voice. */
async function earnFromVoice(guildId: string, member: GuildMember) {
  const day = { guildId, userId: member.id, day: utcDay() };
  const today = await activityCollection().findOne(day);
  // The cap is reached in minutes and the evening in voice goes on.
  if ((today?.voiceEarned ?? 0) >= VOICE_GOLD_DAILY_CAP) return;
  const minute = Math.floor(Date.now() / VOICE_SWEEP_INTERVAL_MS);
  await earnCapped(
    `voice:${minute}:${guildId}:${member.id}`,
    guildId,
    {
      userId: member.id,
      amount: VOICE_GOLD_PER_MINUTE,
      reason: "voice_activity",
      userInfo: userInfoFromMember(member, member.user),
    },
    "voiceEarned",
    VOICE_GOLD_DAILY_CAP,
    { voiceMinutes: 1 },
  );
}

async function sweepVoiceGold(client: Client) {
  for (const guild of client.guilds.cache.values()) {
    for (const members of eligibleVoiceMembersByChannel(guild).values()) {
      if (members.length < VOICE_MIN_HUMANS) continue;
      await Promise.all(
        members.map((member) =>
          earnFromVoice(guild.id, member).catch(logFailure("Voice earn")),
        ),
      );
    }
  }
}

let voiceSweepStarted = false;

/**
 * Starts the once-a-minute voice payout sweep. Interval-based (not
 * voiceStateUpdate-based) so it's restart-safe with no in-memory state.
 * Must run in exactly one process — call from the services/default boot.
 */
function startVoiceGoldSweep(client: Client) {
  if (voiceSweepStarted) return;
  voiceSweepStarted = true;
  setInterval(() => {
    sweepVoiceGold(client).catch(logFailure("Voice sweep"));
  }, VOICE_SWEEP_INTERVAL_MS);
  console.log("🪙 Voice gold sweep started (1g/min, ≥2 humans, 3g/day cap)");
}

// ─── Read Model ───────────────────────────────────────────────────────

export interface TodayActivity {
  chatEarned: number;
  attachBonuses: number;
  linkBonuses: number;
  firstHowl: boolean;
  reactionEarned: number;
  voiceEarned: number;
  voiceMinutes: number;
  totalEarned: number;
}

/** Today's silent earnings for /gold balance and the wolf's balance tool. */
async function fetchTodayActivity(
  guildId: string,
  userId: string,
): Promise<TodayActivity> {
  const day = { guildId, userId, day: utcDay() };
  const doc = await activityCollection().findOne(day);
  const chatEarned = (doc?.chatEarned as number) ?? 0;
  const attachBonuses = (doc?.attachBonuses as number) ?? 0;
  const linkBonuses = (doc?.linkBonuses as number) ?? 0;
  const firstHowl = Boolean(doc?.firstHowlAt);
  const reactionEarned = (doc?.reactionEarned as number) ?? 0;
  const voiceEarned = (doc?.voiceEarned as number) ?? 0;
  return {
    chatEarned,
    attachBonuses,
    linkBonuses,
    firstHowl,
    reactionEarned,
    voiceEarned,
    voiceMinutes: (doc?.voiceMinutes as number) ?? 0,
    totalEarned:
      chatEarned +
      attachBonuses * CHAT_ATTACHMENT_BONUS_GOLD +
      linkBonuses * CHAT_LINK_BONUS_GOLD +
      (firstHowl ? FIRST_HOWL_GOLD : 0) +
      reactionEarned +
      voiceEarned,
  };
}

export default {
  handleChatMessage,
  handleReactionReceived,
  grantHighlightBonus,
  startVoiceGoldSweep,
  fetchTodayActivity,
};
