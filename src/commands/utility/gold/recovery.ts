/**
 * What the gold economy finishes after a restart: the games an earlier
 * process left open, and the ransoms it was in the middle of.
 */

import type { Client } from "discord.js";
import { recoverDeathrolls } from "../deathroll/persistence.ts";
import { recoverRoyales } from "../deathroll/royalePersistence.ts";
import { recoverHeists } from "../heist/heistPersistence.ts";
import { returnAbandonedStakes } from "./goldEscrow.ts";
import { checkTransactions } from "./goldTransaction.ts";
import { settleGold } from "./settlement.ts";

/**
 * Starts every recovery on its own, each tried until it is through, so an
 * outage at start only delays it and one that is stuck holds up no other.
 * Must run in the one process that plays the games. Never throws.
 */
export function startGoldRecovery(client: Client) {
  void checkTransactions();
  void settleGold("interrupted deathrolls", () => recoverDeathrolls(client));
  void settleGold("interrupted royales", () => recoverRoyales(client));
  void settleGold("interrupted heists", () => recoverHeists(client));
  void settleGold("interrupted ransoms", () =>
    returnAbandonedStakes("ransom", "ransom_refund"),
  );
}
