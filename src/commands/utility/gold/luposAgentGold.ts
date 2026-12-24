/**
 * The wolf's economy: gold operations exposed to the Lupos agent as
 * Discord tools (via tools-service → lupos-bot HTTP forwarding).
 *
 * Lupos has his own wallet (the hoard) and is closed-loop: gifts come
 * OUT of the hoard, mugged gold goes INTO it (or scatters to the
 * conversation, 50/50). Hard caps live here — no prompt can reach
 * past them: gift amounts 1-5g at most once per target per day,
 * mug amounts 1-3g at most three times per target per day, and whoever
 * Lupos is answering can set off at most five gold actions (gifts and
 * mugs together) per day in a guild.
 */

import { randomUUID } from "node:crypto";
import type { Client, Guild, Message } from "discord.js";
import type { ClientSession } from "mongodb";
import { getMongoDb } from "../commandUtils.ts";
import {
  fetchLiveStreak,
  fetchWallet,
  seedHoard,
  userInfoFromMember,
  walletsCollection,
} from "./goldRepository.ts";
import type { GoldMovement } from "./goldRepository.ts";
import { transferGold } from "./goldEscrow.ts";
import type { Transfer } from "./goldEscrow.ts";
import { GoldRefusal, tryOnce } from "./goldTransaction.ts";
import { computeScatterPileCount, formatGold, utcDay } from "./goldMath.ts";
import ActivityGold from "./activityGold.ts";
import {
  buildScatterAssignments,
  formatScatterLine,
  pickScatterTargets,
} from "./goldScatter.ts";
import type { ScatterAssignment, ScatterTarget } from "./goldScatter.ts";

// ─── Hard Caps (enforced here, not in the persona prompt) ─────────────

// Gold amounts are one tenth of what gold first shipped with — see the
// header in goldMath.ts.
export const LUPOS_GIFT_MIN = 1;
export const LUPOS_GIFT_MAX = 5;
export const LUPOS_MUG_MIN = 1;
export const LUPOS_MUG_MAX = 3;
/** Chance a mug fumbles and the gold scatters instead of joining the hoard. */
export const LUPOS_MUG_DROP_CHANCE = 0.5;
export const LUPOS_GIFTS_PER_TARGET_PER_DAY = 1;
export const LUPOS_MUGS_PER_TARGET_PER_DAY = 3;
/**
 * Gold actions (gifts + mugs) one requester — the person Lupos is
 * answering — can set off per UTC day in a guild, whoever the targets.
 */
export const LUPOS_GOLD_ACTIONS_PER_REQUESTER_PER_DAY = 5;
/** Starting hoard for a guild the wolf has never operated in. */
export const LUPOS_HOARD_SEED_GOLD = 100;

const DAILY_ACTIONS_COLLECTION = "LuposGoldDailyActions";
// Its own collection: LuposGoldDailyActions is unique on
// (guildId, targetId, day), which requester documents do not have.
const REQUESTER_DAILY_ACTIONS_COLLECTION = "LuposGoldRequesterDailyActions";

// ─── Moving the Wolf's Gold ───────────────────────────────────────────

/** Spends one of the day's `cap`, or refuses the movement it is part of. */
async function spendAllowance(
  session: ClientSession,
  collectionName: string,
  whose: { guildId: string; day: string } & Record<string, string>,
  counter: string,
  cap: number,
  refusal: "daily_cap" | "requester_cap",
) {
  const collection = getMongoDb().collection(collectionName);
  const spent = await collection.findOne(whose, { session });
  if ((spent?.[counter] ?? 0) >= cap) throw new GoldRefusal(refusal);
  await collection.updateOne(
    whose,
    { $inc: { [counter]: 1 }, $set: { updatedAt: Date.now() } },
    { session, upsert: true },
  );
}

interface WolfAction {
  kind: "gifts" | "mugs";
  targetId: string;
  /** Whom Lupos is answering; nobody outside a Discord conversation. */
  requesterId: string | undefined;
  from: { userId: string; userInfo: { username: string; displayName: string } };
  to: GoldMovement[];
  meta: Record<string, unknown>;
}

/**
 * Moves gold because Lupos wants to. The day's limits are spent by the
 * same transaction, so only an action that moved gold counts.
 */
function moveForWolf(guildId: string, action: WolfAction) {
  const { kind, targetId, requesterId, from, to, meta } = action;
  const day = utcDay();
  return tryOnce<Transfer, "daily_cap" | "requester_cap" | "insufficient">(
    randomUUID(),
    async (session) => {
      if (requesterId) {
        await spendAllowance(
          session,
          REQUESTER_DAILY_ACTIONS_COLLECTION,
          { guildId, requesterId, day },
          "actions",
          LUPOS_GOLD_ACTIONS_PER_REQUESTER_PER_DAY,
          "requester_cap",
        );
      }
      await spendAllowance(
        session,
        DAILY_ACTIONS_COLLECTION,
        { guildId, targetId, day },
        kind,
        kind === "gifts"
          ? LUPOS_GIFTS_PER_TARGET_PER_DAY
          : LUPOS_MUGS_PER_TARGET_PER_DAY,
        "daily_cap",
      );
      const reason = kind === "gifts" ? "lupos_gift" : "lupos_mug";
      return transferGold(session, guildId, from, reason, to, meta);
    },
  );
}

export interface RequesterCapResult {
  ok: false;
  reason: "requester_cap";
  summary: string;
}

const REQUESTER_CAP: RequesterCapResult = {
  ok: false,
  reason: "requester_cap",
  summary: `You've already had Lupos move gold ${LUPOS_GOLD_ACTIONS_PER_REQUESTER_PER_DAY} times today — no more gifts or muggings on your say-so until tomorrow (UTC).`,
};

/** Mongo went silent at the wrong moment, and cannot be asked either. */
const UNCLEAR = {
  ok: false,
  reason: "unknown",
  summary:
    "The gold may or may not have moved: the bank stopped answering. Check the balances before trying again.",
} as const;

const WOLF_INFO = { username: "Lupos", displayName: "Lupos" };

/**
 * The wolf's wallet in this guild, with the starting hoard paid in once:
 * gold may have reached the wallet (a scatter, a tribute) before the wolf
 * first needed it, so its existence says nothing about the seed.
 * Exported for the heist (the hoard is the raid target).
 */
export async function ensureWolfWallet(guildId: string, botUserId: string) {
  const wallet = await fetchWallet(guildId, botUserId);
  if (wallet?.hoardSeeded) return wallet;
  await seedHoard(guildId, botUserId, LUPOS_HOARD_SEED_GOLD, WOLF_INFO);
  return fetchWallet(guildId, botUserId);
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, Math.round(value)));
}

// ─── Balance ──────────────────────────────────────────────────────────

/**
 * Wallet summary for the agent: balance, rank position, and the wolf's
 * own hoard for context.
 */
export async function luposGetGoldBalance(
  client: Client,
  guildId: string,
  userId: string,
) {
  const botUserId = client.user!.id;
  const [wallet, wolfWallet, todayActivity] = await Promise.all([
    fetchWallet(guildId, userId),
    ensureWolfWallet(guildId, botUserId),
    ActivityGold.fetchTodayActivity(guildId, userId),
  ]);

  let rank: number | null = null;
  if (wallet) {
    rank =
      (await walletsCollection().countDocuments({
        guildId,
        balance: { $gt: wallet.balance },
      })) + 1;
  }

  return {
    userId,
    hasWallet: wallet !== null,
    balance: wallet?.balance ?? 0,
    balanceDisplay: formatGold(wallet?.balance ?? 0),
    lifetimeEarned: wallet?.lifetimeEarned ?? 0,
    dailyStreak: wallet ? await fetchLiveStreak(guildId, wallet) : 0,
    earnedTodayFromActivity: todayActivity.totalEarned,
    todayActivity,
    leaderboardRank: rank,
    wolfHoard: wolfWallet?.balance ?? 0,
    wolfHoardDisplay: formatGold(wolfWallet?.balance ?? 0),
  };
}

// ─── Gift ─────────────────────────────────────────────────────────────

export type LuposGiftResult =
  | {
      ok: true;
      amount: number;
      targetBalance: number;
      hoardBalance: number;
      summary: string;
    }
  | {
      ok: false;
      reason:
        | "daily_cap"
        | "hoard_empty"
        | "target_is_bot"
        | "failed"
        | "unknown";
      summary: string;
    };

/**
 * Gives gold from the wolf's hoard to a member. Clamped to 1-5g and at
 * most once per target per UTC day, regardless of what the model asks;
 * with a `requesterUserId`, it also spends one of their five daily gold
 * actions.
 */
export async function luposGiveGold(
  client: Client,
  guild: Guild,
  targetUserId: string,
  requestedAmount: number,
  note: string | undefined,
  requesterUserId?: string,
): Promise<LuposGiftResult | RequesterCapResult> {
  const botUserId = client.user!.id;
  const targetMember = await guild.members
    .fetch(targetUserId)
    .catch(() => null);
  if (!targetMember || targetMember.user.bot) {
    return {
      ok: false,
      reason: "target_is_bot",
      summary: "That target is a bot or not in this server — no gold moved.",
    };
  }

  const amount = clamp(
    requestedAmount || LUPOS_GIFT_MIN,
    LUPOS_GIFT_MIN,
    LUPOS_GIFT_MAX,
  );

  const hoardEmpty: LuposGiftResult = {
    ok: false,
    reason: "hoard_empty",
    summary:
      "The hoard is empty — the wolf has nothing left to give. Mug someone first.",
  };
  const wolfWallet = await ensureWolfWallet(guild.id, botUserId);
  if ((wolfWallet?.balance ?? 0) < amount) return hoardEmpty;

  const gift = await moveForWolf(guild.id, {
    kind: "gifts",
    targetId: targetUserId,
    requesterId: requesterUserId,
    from: { userId: botUserId, userInfo: WOLF_INFO },
    to: [
      {
        userId: targetUserId,
        amount,
        reason: "lupos_gift",
        userInfo: userInfoFromMember(targetMember, targetMember.user),
        meta: { from: botUserId, note },
      },
    ],
    meta: { to: targetUserId, note },
  });
  if (!gift.ok) {
    switch (gift.error) {
      case "requester_cap":
        return REQUESTER_CAP;
      case "daily_cap":
        return {
          ok: false,
          reason: "daily_cap",
          summary: `Already gifted ${targetMember.displayName} today — one gift per person per day.`,
        };
      case "insufficient":
        return hoardEmpty;
      case "unknown":
        return UNCLEAR;
      case "failed":
        return {
          ok: false,
          reason: "failed",
          summary: "The gift failed — no gold moved.",
        };
    }
  }

  const [targetBalance] = gift.received;
  return {
    ok: true,
    amount,
    targetBalance,
    hoardBalance: gift.balance,
    summary: `Gave ${formatGold(amount)} from the hoard to ${targetMember.displayName} (their balance: ${formatGold(targetBalance)}, hoard: ${formatGold(gift.balance)}).`,
  };
}

// ─── Mug ──────────────────────────────────────────────────────────────

export type LuposMugResult =
  | {
      ok: true;
      outcome: "hoarded" | "scattered";
      amount: number;
      victimBalance: number;
      hoardBalance: number;
      /** Ready-to-quote mention line when the loot scattered. */
      scatterText: string | null;
      summary: string;
    }
  | {
      ok: false;
      reason: "daily_cap" | "broke" | "target_is_bot" | "failed" | "unknown";
      summary: string;
    };

/**
 * Mugs a member: 1-3g (never more than they carry), at most three times
 * per target per UTC day. Half the time the wolf fumbles and the loot
 * scatters across recent talkers in the channel — the wolf himself is in
 * that pool and may snatch a pile of his own stolen gold. With a
 * `requesterUserId`, it also spends one of their five daily gold actions.
 */
export async function luposMugGold(
  client: Client,
  guild: Guild,
  channelId: string | undefined,
  targetUserId: string,
  requestedAmount: number,
  note: string | undefined,
  requesterUserId?: string,
): Promise<LuposMugResult | RequesterCapResult> {
  const botUserId = client.user!.id;
  const targetMember = await guild.members
    .fetch(targetUserId)
    .catch(() => null);
  if (!targetMember || targetMember.user.bot) {
    return {
      ok: false,
      reason: "target_is_bot",
      summary: "That target is a bot or not in this server — nothing to mug.",
    };
  }

  const victimWallet = await fetchWallet(guild.id, targetUserId);
  const requested = clamp(
    requestedAmount || LUPOS_MUG_MAX,
    LUPOS_MUG_MIN,
    LUPOS_MUG_MAX,
  );
  const amount = Math.min(requested, victimWallet?.balance ?? 0);
  if (amount <= 0) {
    return {
      ok: false,
      reason: "broke",
      summary: `${targetMember.displayName} is broke — pockets full of lint. Nothing to take.`,
    };
  }

  const wolfWallet = await ensureWolfWallet(guild.id, botUserId);

  // 50/50: the loot joins the hoard, or the wolf fumbles it and it
  // scatters across the recent conversation. With nobody around to catch
  // the fumble, the wolf keeps it after all.
  const fumbled = Math.random() < LUPOS_MUG_DROP_CHANCE;
  const piles = fumbled
    ? await scatterMuggedGold(guild, channelId, targetUserId, botUserId, amount)
    : [];
  const shares =
    piles.length > 0
      ? piles
      : [{ target: { userId: botUserId, ...WOLF_INFO }, amount }];

  const mugging = await moveForWolf(guild.id, {
    kind: "mugs",
    targetId: targetUserId,
    requesterId: requesterUserId,
    from: {
      userId: targetUserId,
      userInfo: userInfoFromMember(targetMember, targetMember.user),
    },
    to: shares.map(({ target, amount: pile }) => ({
      userId: target.userId,
      amount: pile,
      reason: piles.length > 0 ? "mug_pickup" : "lupos_mug",
      userInfo: { username: target.username, displayName: target.displayName },
      meta: { muggedFrom: targetUserId, muggedBy: botUserId, note },
    })),
    meta: { by: botUserId, note },
  });
  if (!mugging.ok) {
    switch (mugging.error) {
      case "requester_cap":
        return REQUESTER_CAP;
      case "daily_cap":
        return {
          ok: false,
          reason: "daily_cap",
          summary: `${targetMember.displayName} has already been shaken down ${LUPOS_MUGS_PER_TARGET_PER_DAY} times today — even wolves have limits.`,
        };
      case "unknown":
        return UNCLEAR;
      case "insufficient":
      case "failed":
        return {
          ok: false,
          reason: "failed",
          summary: "The mugging failed — no gold moved.",
        };
    }
  }

  const wolfShare = shares.findIndex(
    ({ target }) => target.userId === botUserId,
  );
  return describeMugging({
    amount,
    victimName: targetMember.displayName,
    victimBalance: mugging.balance,
    hoardBalance: mugging.received[wolfShare] ?? wolfWallet?.balance ?? 0,
    piles,
    wolfPile: piles[wolfShare]?.amount,
  });
}

/** Splits fumbled loot across the channel; empty when nobody is there. */
async function scatterMuggedGold(
  guild: Guild,
  channelId: string | undefined,
  victimId: string,
  botUserId: string,
  amount: number,
): Promise<ScatterAssignment[]> {
  const pool = await buildChannelBystanderPool(
    guild,
    channelId,
    victimId,
    botUserId,
  );
  const count = computeScatterPileCount(amount, pool.length);
  return buildScatterAssignments(amount, pickScatterTargets(pool, count));
}

function describeMugging(mugging: {
  amount: number;
  victimName: string;
  victimBalance: number;
  hoardBalance: number;
  piles: ScatterAssignment[];
  wolfPile: number | undefined;
}): LuposMugResult {
  const { amount, victimName, victimBalance, hoardBalance, piles } = mugging;
  if (piles.length === 0) {
    return {
      ok: true,
      outcome: "hoarded",
      amount,
      victimBalance,
      hoardBalance,
      scatterText: null,
      summary: `Mugged ${formatGold(amount)} from ${victimName} straight into the hoard (their balance: ${formatGold(victimBalance)}, hoard: ${formatGold(hoardBalance)}).`,
    };
  }
  const scatterText = formatScatterLine(piles);
  return {
    ok: true,
    outcome: "scattered",
    amount,
    victimBalance,
    hoardBalance,
    scatterText,
    summary:
      `Mugged ${formatGold(amount)} from ${victimName} but FUMBLED it — the loot scattered: ${scatterText}` +
      (mugging.wolfPile
        ? ` (the wolf snatched ${formatGold(mugging.wolfPile)} back)`
        : ""),
  };
}

/**
 * Recent talkers in the channel (last 25 messages), excluding the victim
 * and bots — except the wolf himself, who is always eligible to snatch.
 */
async function buildChannelBystanderPool(
  guild: Guild,
  channelId: string | undefined,
  victimId: string,
  botUserId: string,
): Promise<ScatterTarget[]> {
  if (!channelId) return [];
  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (!channel || !channel.isTextBased()) return [];
  const recent = await channel.messages.fetch({ limit: 25 }).catch(() => null);
  if (!recent) return [];

  const pool = new Map<string, ScatterTarget>();
  for (const message of recent.values() as IterableIterator<Message>) {
    const author = message.author;
    if (author.id === victimId) continue;
    if (author.bot && author.id !== botUserId) continue;
    pool.set(author.id, {
      userId: author.id,
      ...userInfoFromMember(message.member, author),
    });
  }
  return Array.from(pool.values());
}
