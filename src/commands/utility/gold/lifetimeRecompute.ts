/**
 * Works out every wallet's "Lifetime Earned" again from the ledger, for the
 * wallets whose total was inflated by refunds, gifts and returned stakes.
 *
 * The ledger is written beside each movement, not with it, so rows can be
 * missing. A wallet whose rows do not add up to its balance is therefore
 * left alone: what it earned cannot be known.
 */

import type { Db, Document } from "mongodb";
import { ROYALE_HISTORY_COLLECTION } from "../deathroll/types.ts";
import { sumEarnedGold } from "./lifetimeEarned.ts";
import type { LedgerRow } from "./lifetimeEarned.ts";

export interface LifetimeRecomputeSummary {
  wallets: number;
  alreadyRight: number;
  corrected: number;
  /** The ledger has gaps here, so the stored total was kept. */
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

function withWager(row: Document, wagers: Map<string, number>): LedgerRow {
  const meta = row.meta as Record<string, unknown> | undefined;
  const ledgerRow = row as unknown as LedgerRow;
  if (row.reason !== "royale_pot" || meta?.wager !== undefined) {
    return ledgerRow;
  }
  const wager = wagers.get(meta?.gameId as string) ?? 0;
  return { ...ledgerRow, meta: { ...meta, wager } };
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

  for (const { userId, guildId, balance, createdAt, ...wallet } of wallets) {
    const stored = (wallet.lifetimeEarned as number) ?? 0;
    const rows = await db
      .collection("GoldTransactions")
      .find({ guildId, userId, at: { $gte: createdAt ?? 0 } })
      .toArray();
    const ledgerBalance = rows.reduce((sum, row) => sum + row.amount, 0);
    const earned = sumEarnedGold(
      rows.map((row) => withWager(row, wagers)),
      createdAt ?? 0,
    );
    const known = ledgerBalance === balance;
    summary.goldBefore += stored;
    summary.goldAfter += known ? earned : stored;

    if (!known) {
      summary.unverifiable++;
    } else if (earned === stored) {
      summary.alreadyRight++;
    } else if (!apply) {
      summary.corrected++;
    } else {
      const { matchedCount } = await walletsCollection.updateOne(
        { userId, guildId, balance, lifetimeEarned: wallet.lifetimeEarned },
        { $set: { lifetimeEarned: earned } },
      );
      if (matchedCount > 0) summary.corrected++;
      else summary.changedMeanwhile++;
    }
  }
  return summary;
}
