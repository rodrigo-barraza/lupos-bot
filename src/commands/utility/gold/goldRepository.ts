/**
 * MongoDB data access for the gold economy: per-guild wallets plus a
 * transaction ledger. Every balance change goes through adjustGold /
 * claimDaily here, or the holds in goldEscrow.ts, so the ledger stays
 * complete and balances can never go negative.
 */

import MongoService from "#root/services/MongoService.ts";
import { MONGO_DB_NAME } from "#root/constants.ts";
import utilities from "#root/utilities.ts";
import type { Collection, Document } from "mongodb";
import {
  DAILY_COOLDOWN_MS,
  computeDailyClaim,
  computeStreakGapDays,
  isWithinStreakGrace,
} from "./goldMath.ts";
import { earnedGold } from "./lifetimeEarned.ts";

// ─── Types ────────────────────────────────────────────────────────────

/** One recipient's part of a transfer. */
export interface GoldShare {
  userId: string;
  amount: number;
  reason: GoldReason;
  userInfo?: UserInfo;
  meta?: Record<string, unknown>;
}

/** Gold taken from a balance and not yet returned or paid out. */
export interface HeldGold {
  key: string;
  amount: number;
  reason: GoldReason;
  at: number;
  /** Set on a transfer: who receives it. Missing on a stake. */
  to?: GoldShare[];
}

export interface GoldWallet {
  userId: string;
  guildId: string;
  balance: number;
  lifetimeEarned: number;
  dailyStreak: number;
  bestDailyStreak: number;
  lastDailyAt?: number;
  username?: string;
  displayName?: string;
  held?: HeldGold[];
  /** The latest movement keys applied here, so a repeat changes nothing. */
  settledKeys?: string[];
  /** The wolf's wallet only: the starting hoard has been paid in. */
  hoardSeeded?: boolean;
  createdAt: number;
  updatedAt: number;
}

/** A repeat follows its first attempt within minutes, never fifty later. */
export const SETTLED_KEYS_KEPT = 50;

/** Ledger reasons — one per gold source/sink so history stays queryable. */
export type GoldReason =
  | "daily"
  | "deathroll_win"
  | "deathroll_wager"
  | "deathroll_refund"
  | "deathroll_pot"
  | "guesswho_correct"
  | "shock_drop"
  | "shock_pickup"
  | "shock_crit_bonus"
  | "shock_consolation"
  | "beatup_drop"
  | "beatup_loot"
  | "lupos_gift"
  | "lupos_mug"
  | "lupos_hoard_seed"
  | "mug_pickup"
  | "heist_stake"
  | "heist_refund"
  | "heist_loot"
  | "royale_wager"
  | "royale_refund"
  | "royale_pot"
  | "gift_sent"
  | "gift_received"
  | "ransom"
  | "ransom_refund"
  | "transfer_refund"
  | "chat_activity"
  | "reaction_received"
  | "highlight_bonus"
  | "voice_activity";

export interface UserInfo {
  username: string;
  displayName: string;
}

export type AdjustGoldResult =
  | { ok: true; balance: number }
  | { ok: false; error: "insufficient" | "failed" };

// ─── Collections & Indexes ────────────────────────────────────────────

let goldIndexesEnsured = false;

function getGoldDb() {
  const localMongo = MongoService.getClient("local");
  if (!localMongo)
    throw new Error("MongoService: local client not initialized");
  return localMongo.db(MONGO_DB_NAME);
}

/** Per-user-per-day activity counters — owned by activityGold.ts, named
 * here so claimDaily can consult it without a circular import. */
export const GOLD_ACTIVITY_DAILY_COLLECTION = "GoldActivityDaily";

export function getGoldCollections() {
  const db = getGoldDb();
  const collections = {
    walletsCollection: db.collection("GoldWallets"),
    transactionsCollection: db.collection("GoldTransactions"),
  };

  if (!goldIndexesEnsured) {
    goldIndexesEnsured = true;
    ensureGoldIndexes(collections).catch((err: unknown) =>
      console.error(
        "Failed to ensure gold indexes:",
        utilities.errorMessage(err),
      ),
    );
  }

  return collections;
}

async function ensureGoldIndexes({
  walletsCollection,
  transactionsCollection,
}: {
  walletsCollection: Collection;
  transactionsCollection: Collection;
}) {
  await Promise.all([
    walletsCollection.createIndex({ userId: 1, guildId: 1 }, { unique: true }),
    walletsCollection.createIndex({ guildId: 1, balance: -1 }),
    transactionsCollection.createIndex({ guildId: 1, userId: 1, at: -1 }),
  ]);
  console.log("🪙 Gold collection indexes ensured");
}

// ─── Ledger ───────────────────────────────────────────────────────────

/**
 * Records a ledger entry. Fire-and-forget: the ledger is an audit trail,
 * never a dependency of game flow.
 */
export function recordTransaction(
  guildId: string,
  userId: string,
  amount: number,
  balanceAfter: number,
  reason: GoldReason,
  meta?: Record<string, unknown>,
) {
  try {
    const { transactionsCollection } = getGoldCollections();
    transactionsCollection
      .insertOne({
        guildId,
        userId,
        amount,
        balanceAfter,
        reason,
        ...(meta ? { meta } : {}),
        at: Date.now(),
      })
      .catch((err: unknown) =>
        console.error(
          "[gold] Failed to record transaction:",
          utilities.errorMessage(err),
        ),
      );
  } catch (err: unknown) {
    console.error(
      "[gold] Failed to record transaction:",
      utilities.errorMessage(err),
    );
  }
}

// ─── Wallet Operations ────────────────────────────────────────────────

export async function fetchWallet(
  guildId: string,
  userId: string,
): Promise<GoldWallet | null> {
  const { walletsCollection } = getGoldCollections();
  return (await walletsCollection.findOne({
    userId,
    guildId,
  })) as unknown as GoldWallet | null;
}

export interface AdjustGoldOptions {
  userInfo?: UserInfo;
  meta?: Record<string, unknown>;
  /** Names a credit, so that repeating it pays nothing twice. */
  key?: string;
}

/** The wallet fields that follow a member's current names. */
export function nameFields(userInfo?: UserInfo) {
  return userInfo
    ? { username: userInfo.username, displayName: userInfo.displayName }
    : {};
}

function isDuplicateKeyError(error: unknown) {
  return (error as { code?: number }).code === 11000;
}

async function creditWallet(
  guildId: string,
  userId: string,
  amount: number,
  reason: GoldReason,
  opts?: AdjustGoldOptions,
): Promise<AdjustGoldResult> {
  const { walletsCollection } = getGoldCollections();
  const now = Date.now();
  const update: Document = {
    $inc: {
      balance: amount,
      lifetimeEarned: earnedGold(reason, amount, opts?.meta),
    },
    $set: { updatedAt: now, ...nameFields(opts?.userInfo) },
    $setOnInsert: { createdAt: now, dailyStreak: 0, bestDailyStreak: 0 },
  };
  let doc: Document | null = null;
  if (opts?.key) {
    update.$push = {
      settledKeys: { $each: [opts.key], $slice: -SETTLED_KEYS_KEPT },
    };
    doc = await walletsCollection.findOneAndUpdate(
      { userId, guildId, settledKeys: { $ne: opts.key } },
      update,
      { returnDocument: "after" },
    );
    const settled = doc ? null : await fetchWallet(guildId, userId);
    if (settled) return { ok: true, balance: settled.balance };
  }
  const upsert = () =>
    walletsCollection.findOneAndUpdate({ userId, guildId }, update, {
      upsert: true,
      returnDocument: "after",
    });
  // A concurrent first credit may create the wallet in between; the second
  // attempt then finds it.
  doc ??= await upsert().catch((error: unknown) => {
    if (!isDuplicateKeyError(error)) throw error;
    return upsert();
  });
  const balance = (doc?.balance as number) ?? amount;
  recordTransaction(guildId, userId, amount, balance, reason, opts?.meta);
  return { ok: true, balance };
}

async function debitWallet(
  guildId: string,
  userId: string,
  amount: number,
  reason: GoldReason,
  opts?: AdjustGoldOptions,
): Promise<AdjustGoldResult> {
  const { walletsCollection } = getGoldCollections();
  const doc = await walletsCollection.findOneAndUpdate(
    { userId, guildId, balance: { $gte: -amount } },
    {
      $inc: { balance: amount },
      $set: { updatedAt: Date.now(), ...nameFields(opts?.userInfo) },
    },
    { returnDocument: "after" },
  );
  if (!doc) return { ok: false, error: "insufficient" };
  const balance = doc.balance as number;
  recordTransaction(guildId, userId, amount, balance, reason, opts?.meta);
  return { ok: true, balance };
}

/**
 * Credits (amount > 0) or debits (amount < 0) a wallet atomically.
 * Debits are guarded by a balance filter so a wallet can never go
 * negative; a debit against a missing or too-poor wallet fails with
 * "insufficient". Credits upsert the wallet on first touch. Never throws:
 * callers must look at `ok`. Gold on its way somewhere else belongs in a
 * hold (goldEscrow.ts), not in a bare debit.
 */
export async function adjustGold(
  guildId: string,
  userId: string,
  amount: number,
  reason: GoldReason,
  opts?: AdjustGoldOptions,
): Promise<AdjustGoldResult> {
  try {
    return amount >= 0
      ? await creditWallet(guildId, userId, amount, reason, opts)
      : await debitWallet(guildId, userId, amount, reason, opts);
  } catch (error: unknown) {
    console.error("[gold] adjustGold failed:", utilities.errorMessage(error));
    return { ok: false, error: "failed" };
  }
}

// ─── Hoard Seed ───────────────────────────────────────────────────────

/**
 * Pays the wolf's starting hoard once per wallet, whether or not gold
 * reached the wallet first. A wallet without the flag may still have been
 * seeded: then the ledger says so, and only the flag is written.
 */
export async function seedHoard(
  guildId: string,
  botUserId: string,
  seedAmount: number,
  userInfo: UserInfo,
) {
  const { walletsCollection, transactionsCollection } = getGoldCollections();
  const reason: GoldReason = "lupos_hoard_seed";
  const wallet = await fetchWallet(guildId, botUserId);
  const seedEntry =
    wallet &&
    (await transactionsCollection.findOne({
      guildId,
      userId: botUserId,
      reason,
      at: { $gte: wallet.createdAt ?? 0 },
    }));
  const amount = seedEntry ? 0 : seedAmount;
  const now = Date.now();
  const flagHoard = () =>
    walletsCollection.findOneAndUpdate(
      { userId: botUserId, guildId, hoardSeeded: { $ne: true } },
      {
        $inc: { balance: amount, lifetimeEarned: 0 },
        $set: { updatedAt: now, hoardSeeded: true, ...nameFields(userInfo) },
        $setOnInsert: { createdAt: now, dailyStreak: 0, bestDailyStreak: 0 },
      },
      { upsert: wallet === null, returnDocument: "after" },
    );
  const doc = await flagHoard().catch((error: unknown) => {
    // Another caller created the wallet a moment ago.
    if (isDuplicateKeyError(error)) return null;
    throw error;
  });
  if (doc && amount > 0) {
    recordTransaction(guildId, botUserId, amount, doc.balance, reason);
  }
}

// ─── Daily Claim ──────────────────────────────────────────────────────

export type DailyClaimResult =
  | {
      claimed: true;
      amount: number;
      streak: number;
      balance: number;
      nextClaimAt: number;
      /** The streak lapsed past the grace window but survived because
       * the user chatted on every skipped day. */
      streakRescuedByChat: boolean;
    }
  | { claimed: false; nextClaimAt: number };

/**
 * A lapsed streak survives when the user chatted (earned counted chat
 * messages) on every full UTC day skipped between claims.
 */
async function chattedEveryGapDay(
  guildId: string,
  userId: string,
  lastDailyAt: number,
  now: number,
): Promise<boolean> {
  const gapDays = computeStreakGapDays(lastDailyAt, now);
  if (gapDays === null || gapDays.length === 0) return false;
  try {
    const chattedDays = await getGoldDb()
      .collection(GOLD_ACTIVITY_DAILY_COLLECTION)
      .countDocuments({
        guildId,
        userId,
        day: { $in: gapDays },
        countedMessages: { $gte: 1 },
      });
    return chattedDays === gapDays.length;
  } catch (error: unknown) {
    console.error(
      "[gold] Streak chat-rescue lookup failed:",
      utilities.errorMessage(error),
    );
    return false;
  }
}

/** Whether chatting is what still keeps a lapsed streak going. */
async function isStreakKeptByChat(
  guildId: string,
  userId: string,
  wallet: GoldWallet | null,
  now: number,
) {
  if (!wallet?.lastDailyAt || (wallet.dailyStreak ?? 0) <= 0) return false;
  if (isWithinStreakGrace(wallet.lastDailyAt, now)) return false;
  return chattedEveryGapDay(guildId, userId, wallet.lastDailyAt, now);
}

/** The streak a claim made now would continue; 0 once it has lapsed. */
export async function fetchLiveStreak(
  guildId: string,
  wallet: GoldWallet,
  now = Date.now(),
): Promise<number> {
  const alive =
    isWithinStreakGrace(wallet.lastDailyAt, now) ||
    (await isStreakKeptByChat(guildId, wallet.userId, wallet, now));
  return alive ? (wallet.dailyStreak ?? 0) : 0;
}

/**
 * Claims the daily gold reward. The write is guarded on the previously
 * read lastDailyAt so a double-click can't pay out twice.
 */
export async function claimDaily(
  guildId: string,
  userId: string,
  userInfo: UserInfo,
): Promise<DailyClaimResult> {
  const { walletsCollection } = getGoldCollections();
  const now = Date.now();
  const wallet = await fetchWallet(guildId, userId);

  const keptAliveByChat = await isStreakKeptByChat(
    guildId,
    userId,
    wallet,
    now,
  );

  const claim = computeDailyClaim(
    wallet?.lastDailyAt,
    wallet?.dailyStreak ?? 0,
    now,
    keptAliveByChat,
  );
  if (!claim.eligible) {
    return { claimed: false, nextClaimAt: claim.nextClaimAt };
  }

  const guard =
    wallet?.lastDailyAt === undefined ? { $exists: false } : wallet.lastDailyAt;
  const filter = { userId, guildId, lastDailyAt: guard };
  const update = {
    $inc: { balance: claim.amount, lifetimeEarned: claim.amount },
    $set: {
      lastDailyAt: now,
      dailyStreak: claim.streak,
      updatedAt: now,
      username: userInfo.username,
      displayName: userInfo.displayName,
    },
    $max: { bestDailyStreak: claim.streak },
    $setOnInsert: { createdAt: now },
  };
  const doc = await walletsCollection
    .findOneAndUpdate(filter, update, {
      upsert: wallet === null,
      returnDocument: "after",
    })
    .catch((error: unknown) => {
      if (!isDuplicateKeyError(error)) throw error;
      // The wallet appeared in between: claim on it, unless what created it
      // was the other half of a double claim.
      return walletsCollection.findOneAndUpdate(filter, update, {
        returnDocument: "after",
      });
    });

  if (!doc) {
    const claimed = await fetchWallet(guildId, userId);
    return {
      claimed: false,
      nextClaimAt: (claimed?.lastDailyAt ?? now) + DAILY_COOLDOWN_MS,
    };
  }

  recordTransaction(
    guildId,
    userId,
    claim.amount,
    doc.balance as number,
    "daily",
    {
      streak: claim.streak,
      ...(keptAliveByChat ? { streakRescuedByChat: true } : {}),
    },
  );
  return {
    claimed: true,
    amount: claim.amount,
    streak: claim.streak,
    balance: doc.balance as number,
    nextClaimAt: claim.nextClaimAt,
    streakRescuedByChat: keptAliveByChat && claim.streak > 1,
  };
}

// ─── Leaderboard ──────────────────────────────────────────────────────

export interface GoldLeaderboardEntry {
  userId: string;
  balance: number;
  lifetimeEarned: number;
  /** 0 once the last claim is too old for the next one to continue it. */
  dailyStreak: number;
}

export async function fetchGoldLeaderboard(
  guildId: string,
  limit: number = 15,
): Promise<{ entries: GoldLeaderboardEntry[]; totalWallets: number }> {
  const { walletsCollection } = getGoldCollections();
  const now = Date.now();
  const [docs, totalWallets] = await Promise.all([
    walletsCollection
      .find({ guildId, balance: { $gt: 0 } })
      .sort({ balance: -1 })
      .limit(limit)
      .toArray(),
    walletsCollection.countDocuments({ guildId }),
  ]);
  return {
    entries: docs.map((d: Document) => ({
      userId: d.userId as string,
      balance: d.balance as number,
      lifetimeEarned: (d.lifetimeEarned as number) ?? 0,
      dailyStreak: isWithinStreakGrace(d.lastDailyAt as number, now)
        ? ((d.dailyStreak as number) ?? 0)
        : 0,
    })),
    totalWallets,
  };
}
