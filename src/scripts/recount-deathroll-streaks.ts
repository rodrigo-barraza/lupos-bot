#!/usr/bin/env node
// ============================================================
// Recount Deathroll Streaks
// ============================================================
// Corrects every player's streaks from the history of their games. They
// have been counted for less long than games are kept, so a best streak
// from before is missing until the player's next game.
//
// It prints totals only, never a member. Running it again changes nothing.
//
// Usage:
//   node src/scripts/recount-deathroll-streaks.ts            # preview only
//   node src/scripts/recount-deathroll-streaks.ts --apply    # write them
// ============================================================

import { MongoClient } from "mongodb";
import { bootstrapEnvironment } from "@rodrigo-barraza/utilities-library/vault";
import { MONGO_DB_NAME } from "#root/constants.ts";
import { recountStreaks } from "#root/commands/utility/deathroll/playerNumbers.ts";

await bootstrapEnvironment();
if (!process.env.MONGO_URI) throw new Error("MONGO_URI is not set");

const apply = process.argv.includes("--apply");
const mongo = await MongoClient.connect(process.env.MONGO_URI);
try {
  const summary = await recountStreaks(mongo.db(MONGO_DB_NAME), apply);
  console.log(`🎲 Deathroll streaks${apply ? "" : " (DRY RUN — no changes)"}`);
  console.log(`  Players:                  ${summary.players}`);
  console.log(
    `  ${apply ? "Corrected:    " : "Would correct:"}            ${summary.corrected}`,
  );
  console.log(`  Changed meanwhile, kept:  ${summary.changedMeanwhile}`);
} finally {
  await mongo.close();
}
