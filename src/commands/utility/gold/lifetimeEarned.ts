/**
 * What counts toward a wallet's "Lifetime Earned". Pure: adjustGold applies
 * it to every credit, and the recompute script applies it to the ledger, so
 * the two can never disagree about what an earning is.
 */

import type { GoldReason } from "./goldRepository.ts";

/**
 * Credits that are earnings. Everything else moves gold that was already
 * someone's: refunds, gifts either way, the hoard's starting capital.
 */
const EARNING_REASONS: ReadonlySet<string> = new Set<GoldReason>([
  "daily",
  "deathroll_win",
  "deathroll_pot",
  "royale_pot",
  "heist_loot",
  "guesswho_correct",
  "shock_pickup",
  "shock_crit_bonus",
  "shock_consolation",
  "beatup_loot",
  "mug_pickup",
  "chat_activity",
  "reaction_received",
  "highlight_bonus",
  "voice_activity",
  // Credited to the wolf alone: what he mugs, and the stakes a busted
  // crew leaves behind.
  "lupos_mug",
  "heist_stake",
]);

/**
 * The part of one ledger movement that was earned. A pot contains the
 * winner's own stake (`meta.wager`), which they only got back.
 */
export function earnedGold(
  reason: string,
  amount: number,
  meta?: Record<string, unknown>,
): number {
  if (amount <= 0 || !EARNING_REASONS.has(reason)) return 0;
  const ownStake =
    reason === "deathroll_pot" || reason === "royale_pot"
      ? Number(meta?.wager ?? 0)
      : 0;
  return Math.max(0, amount - ownStake);
}

export interface LedgerRow {
  guildId: string;
  userId: string;
  amount: number;
  reason: string;
  at: number;
  meta?: Record<string, unknown>;
}

/**
 * Sums what a wallet earned over the ledger. Rows from before the wallet
 * existed belong to an earlier wallet of the same member.
 */
export function sumEarnedGold(rows: LedgerRow[], walletCreatedAt: number) {
  return rows
    .filter((row) => row.at >= walletCreatedAt)
    .reduce(
      (sum, row) => sum + earnedGold(row.reason, row.amount, row.meta),
      0,
    );
}
