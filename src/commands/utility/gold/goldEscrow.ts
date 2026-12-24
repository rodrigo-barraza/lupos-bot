/**
 * Gold that has left a balance but not reached its destination yet.
 *
 * Taking gold and recording that it is owed is ONE write on the payer's
 * wallet: the amount moves from `balance` into a `held` entry. The entry is
 * closed exactly once, by the same write that pays it back or pays it out,
 * so no crash, failed post or repeated attempt can lose a stake or return
 * it twice. What a dead process leaves open is finished at the next start.
 */

import type { Document } from "mongodb";
import { earnedGold } from "./lifetimeEarned.ts";
import {
  SETTLED_KEYS_KEPT,
  adjustGold,
  fetchWallet,
  getGoldCollections,
  nameFields,
  recordTransaction,
} from "./goldRepository.ts";
import type {
  AdjustGoldResult,
  GoldReason,
  GoldShare,
  GoldWallet,
  UserInfo,
} from "./goldRepository.ts";
import { PROCESS_STARTED_AT, settleGold } from "./settlement.ts";

/** Someone's stake in a game, by the key of the hold on their wallet. */
export interface Stake {
  userId: string;
  /** Missing on a snapshot written before stakes were held on the wallet. */
  stakeKey?: string;
}

interface MovementOptions {
  userInfo?: UserInfo;
  meta?: Record<string, unknown>;
}

// ─── Holds ────────────────────────────────────────────────────────────

/**
 * Moves gold from a balance into a hold. Repeating a key is a no-op, so an
 * attempt whose answer was lost can be made again.
 */
export async function holdGold(
  guildId: string,
  userId: string,
  amount: number,
  reason: GoldReason,
  key: string,
  opts?: MovementOptions & { to?: GoldShare[] },
): Promise<AdjustGoldResult> {
  try {
    const { walletsCollection } = getGoldCollections();
    const now = Date.now();
    const held = {
      key,
      amount,
      reason,
      at: now,
      ...(opts?.to ? { to: opts.to } : {}),
    };
    const update: Document = {
      $inc: { balance: -amount },
      $set: { updatedAt: now, ...nameFields(opts?.userInfo) },
      $push: {
        held,
        settledKeys: { $each: [key], $slice: -SETTLED_KEYS_KEPT },
      },
    };
    const doc = await walletsCollection.findOneAndUpdate(
      {
        userId,
        guildId,
        balance: { $gte: amount },
        settledKeys: { $ne: key },
      },
      update,
      { returnDocument: "after" },
    );
    if (doc) {
      const balance = doc.balance as number;
      recordTransaction(guildId, userId, -amount, balance, reason, opts?.meta);
      return { ok: true, balance };
    }
    const wallet = await fetchWallet(guildId, userId);
    return wallet?.settledKeys?.includes(key)
      ? { ok: true, balance: wallet.balance }
      : { ok: false, error: "insufficient" };
  } catch (error: unknown) {
    console.error(`[gold] Holding ${amount}g for ${key} failed:`, error);
    return { ok: false, error: "failed" };
  }
}

/**
 * Closes a hold and credits its owner in the same write: `payout` gold, or
 * the held amount itself when null. A hold that is already closed, or was
 * never opened, leaves the wallet alone.
 */
async function closeHold(
  guildId: string,
  userId: string,
  key: string,
  payout: number | null,
  reason: GoldReason,
  opts?: MovementOptions,
): Promise<AdjustGoldResult> {
  try {
    const wallet = await fetchWallet(guildId, userId);
    const held = wallet?.held?.find((entry) => entry.key === key);
    if (!wallet || !held) return { ok: true, balance: wallet?.balance ?? 0 };

    const credit = payout ?? held.amount;
    const update: Document = {
      $inc: {
        balance: credit,
        lifetimeEarned: earnedGold(reason, credit, opts?.meta),
      },
      $set: { updatedAt: Date.now(), ...nameFields(opts?.userInfo) },
      $pull: { held: { key } },
    };
    const { walletsCollection } = getGoldCollections();
    const doc = await walletsCollection.findOneAndUpdate(
      { userId, guildId, "held.key": key },
      update,
      { returnDocument: "after" },
    );
    if (!doc) return { ok: true, balance: wallet.balance };
    const balance = doc.balance as number;
    if (credit > 0) {
      recordTransaction(guildId, userId, credit, balance, reason, opts?.meta);
    }
    return { ok: true, balance };
  } catch (error: unknown) {
    console.error(`[gold] Closing the hold ${key} failed:`, error);
    return { ok: false, error: "failed" };
  }
}

/** Uses up a hold: its gold is gone, and its owner is paid `payout`. */
export function spendHold(
  guildId: string,
  userId: string,
  key: string,
  payout: number,
  reason: GoldReason,
  opts?: MovementOptions,
) {
  return closeHold(guildId, userId, key, payout, reason, opts);
}

// ─── Stakes ───────────────────────────────────────────────────────────

/**
 * Gives every stake back to the one who paid it. Tries them all before
 * throwing, so one wallet in trouble does not keep the others waiting.
 */
export async function returnStakes(
  guildId: string,
  stakes: Stake[],
  amount: number,
  reason: GoldReason,
  meta: Record<string, unknown> & { gameId: string },
) {
  if (amount <= 0) return;
  let failures = 0;
  for (const { userId, stakeKey } of stakes) {
    const result = stakeKey
      ? await closeHold(guildId, userId, stakeKey, null, reason, { meta })
      : await adjustGold(guildId, userId, amount, reason, {
          meta,
          key: `${meta.gameId}:${userId}:refund`,
        });
    if (!result.ok) failures++;
  }
  if (failures > 0) throw new Error(`${failures} stakes not returned`);
}

/**
 * Pays a pot to its winner and uses up every stake behind it. Repeating it
 * pays nothing twice. Throws when Mongo did not take all of it.
 */
export async function payPot(
  guildId: string,
  stakes: Stake[],
  winner: { userId: string; userInfo?: UserInfo },
  pot: number,
  reason: "deathroll_pot" | "royale_pot",
  meta: { gameId: string; wager: number },
) {
  const { userId: winnerId, userInfo } = winner;
  const own = stakes.find((stake) => stake.userId === winnerId)?.stakeKey;
  const opts = { userInfo, meta };
  const paid = own
    ? await spendHold(guildId, winnerId, own, pot, reason, opts)
    : await adjustGold(guildId, winnerId, pot, reason, {
        ...opts,
        key: `${meta.gameId}:pot`,
      });
  if (!paid.ok) throw new Error("pot not paid");
  await useUpStakes(
    guildId,
    stakes.filter((stake) => stake.userId !== winnerId),
    reason,
  );
}

/** Closes stakes that were lost. A stake without a hold is long gone. */
export async function useUpStakes(
  guildId: string,
  stakes: Stake[],
  reason: GoldReason,
) {
  for (const { userId, stakeKey } of stakes) {
    if (!stakeKey) continue;
    const spent = await spendHold(guildId, userId, stakeKey, 0, reason);
    if (!spent.ok) throw new Error("stake not used up");
  }
}

/**
 * Takes a stake. When Mongo gave no clear answer the gold may have been
 * taken all the same, so whatever is found held is given back.
 */
export async function takeStake(
  guildId: string,
  stake: { userId: string; stakeKey: string; amount: number },
  reason: GoldReason,
  refundReason: GoldReason,
  opts: MovementOptions,
): Promise<AdjustGoldResult> {
  const { userId, stakeKey, amount } = stake;
  const result = await holdGold(
    guildId,
    userId,
    amount,
    reason,
    stakeKey,
    opts,
  );
  if (!result.ok && result.error === "failed") {
    void settleGold(`unanswered stake ${stakeKey}`, () =>
      returnStakes(guildId, [stake], amount, refundReason, {
        gameId: stakeKey,
      }),
    );
  }
  return result;
}

// ─── Transfers ────────────────────────────────────────────────────────

async function deliver(
  guildId: string,
  fromId: string,
  key: string,
  to: GoldShare[],
) {
  for (const [index, share] of to.entries()) {
    const credit = await adjustGold(
      guildId,
      share.userId,
      share.amount,
      share.reason,
      {
        userInfo: share.userInfo,
        meta: share.meta,
        key: `${key}:${index}`,
      },
    );
    if (!credit.ok) throw new Error(`share ${index} not credited`);
  }
  const closed = await spendHold(guildId, fromId, key, 0, "gift_sent");
  if (!closed.ok) throw new Error("transfer not closed");
}

/**
 * A transfer that is one step of a settlement the caller repeats until it
 * went through. Resolves with the payer's balance, or with null when they
 * have too little; throws when Mongo did not take all of it.
 */
export async function completeTransfer(
  guildId: string,
  fromId: string,
  reason: GoldReason,
  key: string,
  to: GoldShare[],
  meta?: Record<string, unknown>,
): Promise<number | null> {
  const amount = to.reduce((sum, share) => sum + share.amount, 0);
  const held = await holdGold(guildId, fromId, amount, reason, key, {
    meta,
    to,
  });
  if (!held.ok) {
    if (held.error === "insufficient") return null;
    throw new Error("transfer not started");
  }
  await deliver(guildId, fromId, key, to);
  return held.balance;
}

export type MoveGoldResult =
  | { ok: true; balance: number; delivered: boolean }
  | { ok: false; error: "insufficient" | "failed" };

/**
 * Moves gold from one wallet to others. The hold on the payer's wallet
 * names the recipients, so once it is taken the transfer always completes:
 * here, in a retry (`delivered: false`), or at the next start.
 */
export async function moveGold(
  guildId: string,
  from: { userId: string; userInfo?: UserInfo },
  reason: GoldReason,
  key: string,
  to: GoldShare[],
  meta?: Record<string, unknown>,
): Promise<MoveGoldResult> {
  const amount = to.reduce((sum, share) => sum + share.amount, 0);
  const held = await holdGold(guildId, from.userId, amount, reason, key, {
    userInfo: from.userInfo,
    meta,
    to,
  });
  if (!held.ok) {
    if (held.error === "failed") {
      void settleGold(`unanswered transfer ${key}`, async () => {
        const closed = await closeHold(
          guildId,
          from.userId,
          key,
          null,
          "transfer_refund",
          { meta },
        );
        if (!closed.ok) throw new Error("transfer not cancelled");
      });
    }
    return held;
  }
  const delivered = await settleGold(`transfer ${key}`, () =>
    deliver(guildId, from.userId, key, to),
  );
  return { ...held, delivered };
}

/**
 * Pays what the house owes a member, and keeps at it while Mongo does not
 * answer. `key` names the payment: it is made once however often it is tried.
 */
export function payFromHouse(
  guildId: string,
  userId: string,
  amount: number,
  reason: GoldReason,
  key: string,
  opts?: MovementOptions,
): Promise<boolean> {
  return settleGold(`${reason} ${key}`, async () => {
    const paid = await adjustGold(guildId, userId, amount, reason, {
      ...opts,
      key,
    });
    if (!paid.ok) throw new Error("payment not credited");
  });
}

// ─── Boot ─────────────────────────────────────────────────────────────

async function fetchAbandonedHolds() {
  const { walletsCollection } = getGoldCollections();
  const wallets = (await walletsCollection
    .find({ "held.0": { $exists: true } })
    .toArray()) as unknown as GoldWallet[];
  return wallets.flatMap(({ guildId, userId, held }) =>
    (held ?? [])
      .filter((entry) => entry.at < PROCESS_STARTED_AT)
      .map((entry) => ({ guildId, userId, ...entry })),
  );
}

/** Completes the transfers the last process left half made. */
export async function resumeTransfers() {
  for (const hold of await fetchAbandonedHolds()) {
    const { guildId, userId, key, to } = hold;
    if (!to) continue;
    await settleGold(`transfer ${key}`, () =>
      deliver(guildId, userId, key, to),
    );
  }
}

/**
 * Returns the stakes no snapshot accounts for: taken, and the process died
 * before the game was written down. `claimed` lists the stake keys of games
 * whose result is known and still being paid.
 */
export async function returnAbandonedStakes(
  reason: GoldReason,
  refundReason: GoldReason,
  claimed: ReadonlySet<string> = new Set(),
) {
  for (const hold of await fetchAbandonedHolds()) {
    const { guildId, userId, key, amount } = hold;
    if (hold.reason !== reason || hold.to || claimed.has(key)) continue;
    await settleGold(`abandoned stake ${key}`, () =>
      returnStakes(guildId, [{ userId, stakeKey: key }], amount, refundReason, {
        gameId: key,
        restart: true,
      }),
    );
  }
}
