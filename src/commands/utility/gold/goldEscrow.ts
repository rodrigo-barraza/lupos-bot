/**
 * Moving gold between wallets, and holding it while a game decides.
 *
 * A transfer is one transaction. Gold that has to wait (a stake until the
 * game ends, a ransom until Discord has lifted the timeout) moves from
 * `balance` into a `held` entry on the same wallet: it is still written
 * down as its owner's, and one later transaction gives it back or spends
 * it. What a dead process leaves held goes back at the next start.
 */

import type { ClientSession } from "mongodb";
import { getMongoDb } from "../commandUtils.ts";
import {
  creditGold,
  debitGold,
  fetchWallet,
  walletsCollection,
} from "./goldRepository.ts";
import type {
  GoldMovement,
  GoldReason,
  GoldWallet,
  UserInfo,
} from "./goldRepository.ts";
import { resolveUnanswered, settleOnce, tryOnce } from "./goldTransaction.ts";
import type { GoldAttempt } from "./goldTransaction.ts";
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

// ─── Within a Transaction ─────────────────────────────────────────────

async function closeHold(
  session: ClientSession,
  guildId: string,
  { userId, stakeKey }: Stake,
) {
  const { matchedCount } = await walletsCollection().updateOne(
    { userId, guildId, "held.key": stakeKey },
    { $pull: { held: { key: stakeKey } } },
    { session },
  );
  if (matchedCount === 0) throw new Error(`stake ${stakeKey} is not held`);
}

/** Uses up a lost stake. One without a hold left the wallet long ago. */
export async function spendStake(
  session: ClientSession,
  guildId: string,
  stake: Stake,
) {
  if (stake.stakeKey) await closeHold(session, guildId, stake);
}

/** Gives a stake back: what is held of it, or `amount` without a hold. */
export async function returnStake(
  session: ClientSession,
  guildId: string,
  stake: Stake,
  amount: number,
  reason: GoldReason,
  meta: Record<string, unknown>,
) {
  const { userId, stakeKey } = stake;
  let owed = amount;
  if (stakeKey) {
    const wallet = await fetchWallet(guildId, userId, session);
    owed = wallet?.held?.find(({ key }) => key === stakeKey)?.amount ?? 0;
    if (owed > 0) await closeHold(session, guildId, stake);
  }
  if (owed > 0) {
    await creditGold(session, guildId, { userId, amount: owed, reason, meta });
  }
}

/** Pays a pot to its winner and uses up every stake in it. */
export async function payPot(
  session: ClientSession,
  guildId: string,
  stakes: Stake[],
  winner: { userId: string; userInfo?: UserInfo },
  amount: number,
  reason: "deathroll_pot" | "royale_pot",
  meta: { gameId: string; wager: number },
) {
  // In a free game nobody staked anything, and the house pays the pot.
  for (const stake of meta.wager > 0 ? stakes : []) {
    await spendStake(session, guildId, stake);
  }
  await creditGold(session, guildId, { ...winner, amount, reason, meta });
}

export interface Transfer {
  /** The payer's balance after it. */
  balance: number;
  /** Each recipient's balance after it, in the order of `to`. */
  received: number[];
}

/** Moves gold from one wallet to others. Refuses more than there is. */
export async function transferGold(
  session: ClientSession,
  guildId: string,
  from: { userId: string; userInfo?: UserInfo },
  reason: GoldReason,
  to: GoldMovement[],
  meta?: Record<string, unknown>,
): Promise<Transfer> {
  const amount = to.reduce((sum, share) => sum + share.amount, 0);
  const payment = { ...from, amount, reason, meta };
  const balance = await debitGold(session, guildId, payment);
  const received: number[] = [];
  for (const share of to) {
    received.push(await creditGold(session, guildId, share));
  }
  return { balance, received };
}

// ─── Movements of Their Own ───────────────────────────────────────────

/** A transfer someone asked for, once per `key`. Never rejects. */
export function moveGold(
  guildId: string,
  from: { userId: string; userInfo?: UserInfo },
  reason: GoldReason,
  key: string,
  to: GoldMovement[],
  meta?: Record<string, unknown>,
) {
  return tryOnce<Transfer, "insufficient">(key, (session) =>
    transferGold(session, guildId, from, reason, to, meta),
  );
}

/**
 * Moves gold from a balance into a hold. Never rejects: when Mongo cannot
 * say whether it did, what is found held later goes back.
 */
export async function takeStake(
  guildId: string,
  stake: { userId: string; stakeKey: string; amount: number },
  reason: GoldReason,
  refundReason: GoldReason,
  opts: MovementOptions,
): Promise<GoldAttempt<{ balance: number }, "insufficient">> {
  const { userId, stakeKey, amount } = stake;
  const key = `hold:${stakeKey}`;
  const taken = await tryOnce<{ balance: number }, "insufficient">(
    key,
    async (session) => {
      const payment = { userId, amount, reason, ...opts };
      const balance = await debitGold(session, guildId, payment);
      const held = { key: stakeKey, amount, reason, at: Date.now() };
      await walletsCollection().updateOne(
        { userId, guildId },
        { $push: { held } },
        { session },
      );
      return { balance };
    },
  );
  if (!taken.ok && taken.error === "unknown") {
    void settleGold(`unanswered stake ${stakeKey}`, async () => {
      const answer = await resolveUnanswered(key);
      if (!answer.ok && answer.error === "unknown") {
        throw new Error("still unanswered");
      }
      if (answer.ok) await returnHold(guildId, stake, refundReason);
    });
  }
  return taken;
}

/** Gives back one stake on its own, once. Rejects when it did not. */
export function returnHold(
  guildId: string,
  stake: Stake & { amount: number },
  reason: GoldReason,
  meta: Record<string, unknown> = {},
) {
  const { userId, stakeKey, amount } = stake;
  return settleOnce(`return:${stakeKey ?? `${meta.gameId}:${userId}`}`, (s) =>
    returnStake(s, guildId, stake, amount, reason, meta),
  );
}

// ─── After a Restart ──────────────────────────────────────────────────

/**
 * Returns the stakes an earlier process took and no game accounts for:
 * it died before the game was written down, or a ransom before Discord
 * answered. `claimed` lists the stakes of games still to be settled.
 * Tries them all, then throws when one is left.
 */
export async function returnAbandonedStakes(
  reason: GoldReason,
  refundReason: GoldReason,
  claimed: ReadonlySet<string> = new Set(),
) {
  const wallets = await getMongoDb()
    .collection<GoldWallet>("GoldWallets")
    .find({ "held.reason": reason })
    .toArray();
  let failures = 0;
  for (const { guildId, userId, held = [] } of wallets) {
    for (const { key, amount, at, ...hold } of held) {
      if (hold.reason !== reason || at >= PROCESS_STARTED_AT) continue;
      if (claimed.has(key)) continue;
      const stake = { userId, stakeKey: key, amount };
      await returnHold(guildId, stake, refundReason, { restart: true }).catch(
        (error: unknown) => {
          failures++;
          console.error(`[gold] Returning stake ${key} failed:`, error);
        },
      );
    }
  }
  if (failures > 0) throw new Error(`${failures} stakes not returned`);
}
