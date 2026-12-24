/**
 * MongoDB data access for the gold economy: per-guild wallets plus a
 * transaction ledger. Every balance change is creditGold or debitGold
 * within a transaction (goldTransaction.ts), which writes its ledger row
 * along with it, so the ledger stays complete and no balance goes negative.
 */

import type { GuildMember, User } from "discord.js";
import type { ClientSession, Collection } from "mongodb";
import { getMongoDb } from "../commandUtils.ts";
import utilities from "#root/utilities.ts";
import {
  computeDailyClaim,
  computeStreakGapDays,
  isWithinStreakGrace,
} from "./goldMath.ts";
import { GoldRefusal, inTransaction } from "./goldTransaction.ts";
import { earnedGold } from "./lifetimeEarned.ts";

// ─── Types ────────────────────────────────────────────────────────────

/** What one wallet gains, or pays; the amount is positive either way. */
export interface GoldMovement {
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
  /** The wolf's wallet only: the starting hoard has been paid in. */
  hoardSeeded?: boolean;
  createdAt: number;
  updatedAt: number;
}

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
  | "chat_activity"
  | "reaction_received"
  | "highlight_bonus"
  | "voice_activity";

export interface UserInfo {
  username: string;
  displayName: string;
}

/** How a member is named in their wallet, inside and outside the guild. */
export function userInfoFromMember(
  member: Pick<GuildMember, "displayName"> | null,
  user: Pick<User, "username">,
): UserInfo {
  return {
    username: user.username,
    displayName: member?.displayName ?? user.username,
  };
}

// ─── Collections ──────────────────────────────────────────────────────

/** Per-user-per-day activity counters — owned by activityGold.ts, named
 * here so claimDaily can consult it without a circular import. */
export const GOLD_ACTIVITY_DAILY_COLLECTION = "GoldActivityDaily";

export const walletsCollection = (): Collection<GoldWallet> =>
  getMongoDb().collection<GoldWallet>("GoldWallets");

const transactionsCollection = () =>
  getMongoDb().collection("GoldTransactions");

// ─── Wallet Operations ────────────────────────────────────────────────

export function fetchWallet(
  guildId: string,
  userId: string,
  session?: ClientSession,
): Promise<GoldWallet | null> {
  return walletsCollection().findOne({ userId, guildId }, { session });
}

/** Changes a balance and writes the ledger row for it. */
async function changeBalance(
  session: ClientSession,
  guildId: string,
  movement: GoldMovement,
  sign: 1 | -1,
): Promise<number> {
  const { userId, reason, userInfo, meta } = movement;
  const amount = sign * movement.amount;
  const now = Date.now();
  const wallet = await walletsCollection().findOneAndUpdate(
    {
      userId,
      guildId,
      ...(sign < 0 ? { balance: { $gte: movement.amount } } : {}),
    },
    {
      $inc: {
        balance: amount,
        lifetimeEarned: earnedGold(reason, amount, meta),
      },
      $set: {
        updatedAt: now,
        ...(userInfo
          ? { username: userInfo.username, displayName: userInfo.displayName }
          : {}),
      },
      $setOnInsert: { createdAt: now, dailyStreak: 0, bestDailyStreak: 0 },
    },
    { session, upsert: sign > 0, returnDocument: "after" },
  );
  if (!wallet) throw new GoldRefusal("insufficient");
  await transactionsCollection().insertOne(
    {
      guildId,
      userId,
      amount,
      balanceAfter: wallet.balance,
      reason,
      ...(meta ? { meta } : {}),
      at: now,
    },
    { session },
  );
  return wallet.balance;
}

/** Pays gold into a wallet, creating it on first touch. Returns its balance. */
export function creditGold(
  session: ClientSession,
  guildId: string,
  movement: GoldMovement,
) {
  return changeBalance(session, guildId, movement, 1);
}

/**
 * Takes gold out of a balance and returns what is left. Refuses with
 * "insufficient" when there is too little. Gold that waits for something
 * belongs in a hold (goldEscrow.ts), not in a bare debit.
 */
export function debitGold(
  session: ClientSession,
  guildId: string,
  movement: GoldMovement,
) {
  return changeBalance(session, guildId, movement, -1);
}

// ─── Hoard Seed ───────────────────────────────────────────────────────

/**
 * Pays the wolf's starting hoard once per wallet, whether or not gold
 * reached the wallet first. A wallet without the flag may still have been
 * seeded: then the ledger says so, and only the flag is written.
 */
export function seedHoard(
  guildId: string,
  botUserId: string,
  seedAmount: number,
  userInfo: UserInfo,
) {
  const reason: GoldReason = "lupos_hoard_seed";
  return inTransaction(async (session) => {
    const wallet = await fetchWallet(guildId, botUserId, session);
    if (wallet?.hoardSeeded) return;
    const seedEntry =
      wallet &&
      (await transactionsCollection().findOne(
        {
          guildId,
          userId: botUserId,
          reason,
          at: { $gte: wallet.createdAt ?? 0 },
        },
        { session },
      ));
    if (!seedEntry) {
      const seed = { userId: botUserId, amount: seedAmount, reason, userInfo };
      await creditGold(session, guildId, seed);
    }
    await walletsCollection().updateOne(
      { userId: botUserId, guildId },
      { $set: { hoardSeeded: true } },
      { session },
    );
  });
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
 * messages) on every full UTC day skipped between claims. Rejects when that
 * cannot be read: a claim must fail then, not start the streak over.
 */
async function chattedEveryGapDay(
  guildId: string,
  userId: string,
  lastDailyAt: number,
  now: number,
  session?: ClientSession,
): Promise<boolean> {
  const gapDays = computeStreakGapDays(lastDailyAt, now);
  if (gapDays === null || gapDays.length === 0) return false;
  const chattedDays = await getMongoDb()
    .collection(GOLD_ACTIVITY_DAILY_COLLECTION)
    .countDocuments(
      {
        guildId,
        userId,
        day: { $in: gapDays },
        countedMessages: { $gte: 1 },
      },
      { session },
    );
  return chattedDays === gapDays.length;
}

/** Whether chatting is what still keeps a lapsed streak going. */
async function isStreakKeptByChat(
  guildId: string,
  userId: string,
  wallet: GoldWallet | null,
  now: number,
  session?: ClientSession,
) {
  if (!wallet?.lastDailyAt || (wallet.dailyStreak ?? 0) <= 0) return false;
  if (isWithinStreakGrace(wallet.lastDailyAt, now)) return false;
  const { lastDailyAt } = wallet;
  return chattedEveryGapDay(guildId, userId, lastDailyAt, now, session);
}

/** The streak a claim made now would continue; 0 once it has lapsed. */
export async function fetchLiveStreak(
  guildId: string,
  wallet: GoldWallet,
  now = Date.now(),
): Promise<number> {
  const alive =
    isWithinStreakGrace(wallet.lastDailyAt, now) ||
    (await isStreakKeptByChat(guildId, wallet.userId, wallet, now).catch(
      (error: unknown) => {
        console.error(
          "[gold] Streak chat-rescue lookup failed:",
          utilities.errorMessage(error),
        );
        return false;
      },
    ));
  return alive ? (wallet.dailyStreak ?? 0) : 0;
}

/** Claims the daily gold reward. A double click finds it claimed. */
export function claimDaily(
  guildId: string,
  userId: string,
  userInfo: UserInfo,
): Promise<DailyClaimResult> {
  const now = Date.now();
  return inTransaction(async (session) => {
    const wallet = await fetchWallet(guildId, userId, session);
    const keptAliveByChat = await isStreakKeptByChat(
      guildId,
      userId,
      wallet,
      now,
      session,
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
    const { amount, streak, nextClaimAt } = claim;
    const balance = await creditGold(session, guildId, {
      userId,
      amount,
      reason: "daily",
      userInfo,
      meta: {
        streak,
        ...(keptAliveByChat ? { streakRescuedByChat: true } : {}),
      },
    });
    await walletsCollection().updateOne(
      { userId, guildId },
      {
        $set: { lastDailyAt: now, dailyStreak: streak },
        $max: { bestDailyStreak: streak },
      },
      { session },
    );
    return {
      claimed: true,
      amount,
      streak,
      balance,
      nextClaimAt,
      streakRescuedByChat: keptAliveByChat && streak > 1,
    };
  });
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
  const [wallets, totalWallets] = await Promise.all([
    walletsCollection()
      .find({ guildId, balance: { $gt: 0 } })
      .sort({ balance: -1 })
      .limit(limit)
      .toArray(),
    walletsCollection().countDocuments({ guildId }),
  ]);
  const entries = await Promise.all(
    wallets.map(async (wallet) => ({
      userId: wallet.userId,
      balance: wallet.balance,
      lifetimeEarned: wallet.lifetimeEarned ?? 0,
      dailyStreak: await fetchLiveStreak(guildId, wallet),
    })),
  );
  return { entries, totalWallets };
}
