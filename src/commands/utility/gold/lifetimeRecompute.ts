/**
 * Works out every wallet's "Lifetime Earned" again from the ledger, for the
 * wallets whose total was inflated by refunds, gifts and returned stakes.
 *
 * Old ledger rows were written beside their movement, not with it, so some
 * can be missing. A wallet whose rows do not add up to its balance is
 * therefore left alone, and so is one with a pot whose own stake nothing
 * tells: what they earned cannot be known.
 */

import type { Db } from "mongodb";
import { ROYALE_HISTORY_COLLECTION } from "../deathroll/types.ts";
import { sumEarnedGold } from "./lifetimeEarned.ts";
import type { LedgerRow } from "./lifetimeEarned.ts";

export interface LifetimeRecomputeSummary {
  wallets: number;
  alreadyRight: number;
  corrected: number;
  /** The ledger does not tell what was earned: the stored total was kept. */
  unverifiable: number;
  /** The wallet earned gold while it was being worked out. */
  changedMeanwhile: number;
  goldBefore: number;
  goldAfter: number;
}

/** Royale pots do not all carry the winner's own stake; the history does. */
async function fetchRoyaleWagers(db: Db) {
  const royales = await db
    .collection(ROYALE_HISTORY_COLLECTION)
    .find({}, { projection: { gameId: 1, wager: 1 } })
    .toArray();
  return new Map(
    royales.map((royale) => [royale.gameId as string, royale.wager as number]),
  );
}

/**
 * What the winner of a pot had staked in it: by the pot itself, by the
 * game's history, or by what their own wallet paid into that game. Null
 * when none of them says.
 */
function findOwnStake(
  pot: LedgerRow,
  rows: LedgerRow[],
  wagers: Map<string, number>,
): number | null {
  const gameId = pot.meta?.gameId as string;
  const known = (pot.meta?.wager as number) ?? wagers.get(gameId);
  if (known !== undefined) return known;
  const game = pot.reason.replace("_pot", "");
  const stakes = rows.filter(
    ({ reason, meta }) =>
      gameId !== undefined &&
      meta?.gameId === gameId &&
      [`${game}_wager`, `${game}_refund`].includes(reason),
  );
  if (stakes.length === 0) return null;
  return stakes.reduce((paid, { amount }) => paid - amount, 0);
}

/** What a wallet earned by its ledger, or null when that cannot be known. */
function recompute(
  rows: LedgerRow[],
  wallet: { balance: number; createdAt: number },
  wagers: Map<string, number>,
): number | null {
  const ledgerBalance = rows.reduce((sum, { amount }) => sum + amount, 0);
  if (ledgerBalance !== wallet.balance) return null;
  const complete: LedgerRow[] = [];
  for (const row of rows) {
    if (!row.reason.endsWith("_pot")) {
      complete.push(row);
      continue;
    }
    const wager = findOwnStake(row, rows, wagers);
    if (wager === null) return null;
    complete.push({ ...row, meta: { ...row.meta, wager } });
  }
  return sumEarnedGold(complete, wallet.createdAt);
}

/** Changes nothing unless `apply` is set. */
export async function recomputeLifetimeGold(
  db: Db,
  apply: boolean,
): Promise<LifetimeRecomputeSummary> {
  const walletsCollection = db.collection("GoldWallets");
  const wagers = await fetchRoyaleWagers(db);
  const wallets = await walletsCollection.find({}).toArray();
  const summary: LifetimeRecomputeSummary = {
    wallets: wallets.length,
    alreadyRight: 0,
    corrected: 0,
    unverifiable: 0,
    changedMeanwhile: 0,
    goldBefore: 0,
    goldAfter: 0,
  };

  for (const {
    userId,
    guildId,
    balance,
    createdAt = 0,
    ...wallet
  } of wallets) {
    const stored = (wallet.lifetimeEarned as number) ?? 0;
    const rows = await db
      .collection<LedgerRow>("GoldTransactions")
      .find({ guildId, userId, at: { $gte: createdAt } })
      .toArray();
    const earned = recompute(rows, { balance, createdAt }, wagers);
    summary.goldBefore += stored;

    if (earned === null) {
      summary.unverifiable++;
      summary.goldAfter += stored;
      continue;
    }
    if (earned === stored) {
      summary.alreadyRight++;
    } else if (!apply) {
      summary.corrected++;
    } else {
      const { matchedCount } = await walletsCollection.updateOne(
        { userId, guildId, balance, lifetimeEarned: wallet.lifetimeEarned },
        { $set: { lifetimeEarned: earned } },
      );
      if (matchedCount === 0) {
        const kept = await walletsCollection.findOne({ userId, guildId });
        summary.changedMeanwhile++;
        summary.goldAfter += (kept?.lifetimeEarned as number) ?? 0;
        continue;
      }
      summary.corrected++;
    }
    summary.goldAfter += earned;
  }
  return summary;
}
