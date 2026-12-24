#!/usr/bin/env node
// ============================================================
// Recompute Lifetime Gold
// ============================================================
// Corrects every wallet's "Lifetime Earned" from the gold ledger. Totals
// used to include refunds, gifts and the winner's own returned stake.
//
// What it cannot know:
//   - Rows can be missing from the older part of the ledger. A wallet whose
//     rows do not add up to its balance keeps its stored total.
//   - Rows from before a wallet was created belong to an earlier wallet of
//     the same member and are ignored.
//   - A royale pot that names no wager is looked up in the royale history,
//     then in what the same wallet paid into that game. When neither says,
//     the wallet keeps its stored total.
//
// It prints totals only, never a member. Running it again changes nothing.
//
// Usage:
//   node src/scripts/recompute-lifetime-gold.ts            # preview only
//   node src/scripts/recompute-lifetime-gold.ts --apply    # write the totals
// ============================================================

import { MongoClient } from "mongodb";
import { createVaultClient } from "@rodrigo-barraza/utilities-library/vault";
import { MONGO_DB_NAME } from "#root/constants.ts";
import { recomputeLifetimeGold } from "#root/commands/utility/gold/lifetimeRecompute.ts";

// ─── Boot: resolve secrets ──────────────────────────────────────
const vault = createVaultClient();
const secrets = await vault.fetch();
for (const [key, value] of Object.entries(secrets)) {
  if (process.env[key] === undefined) process.env[key] = value;
}

const APPLY = process.argv.slice(2).includes("--apply");
const MONGO_URI = process.env.MONGO_URI;

// ─── Main ───────────────────────────────────────────────────────
async function main() {
  if (!MONGO_URI) {
    console.error("❌ MONGO_URI not set");
    process.exit(1);
  }

  const mongoClient = new MongoClient(MONGO_URI);
  await mongoClient.connect();
  const summary = await recomputeLifetimeGold(
    mongoClient.db(MONGO_DB_NAME),
    APPLY,
  );
  await mongoClient.close();

  console.log(`🪙 Lifetime gold${APPLY ? "" : " (DRY RUN — no changes)"}`);
  console.log(`  Wallets:                   ${summary.wallets}`);
  console.log(`  Already right:             ${summary.alreadyRight}`);
  console.log(
    `  ${APPLY ? "Corrected:      " : "Would correct:  "}          ${summary.corrected}`,
  );
  console.log(`  Ledger incomplete, kept:   ${summary.unverifiable}`);
  console.log(`  Changed meanwhile, kept:   ${summary.changedMeanwhile}`);
  console.log(
    `  Total lifetime gold:       ${summary.goldBefore} → ${summary.goldAfter}`,
  );
}

main().catch((error: Error) => {
  console.error("Fatal error:", error.message);
  process.exit(1);
});
