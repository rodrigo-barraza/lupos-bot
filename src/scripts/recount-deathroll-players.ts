#!/usr/bin/env node
// ============================================================
// Recount Deathroll Players
// ============================================================
// Corrects every player's rating and streaks from the history of their
// games. Streaks have been counted for less long than games are kept, so a
// best streak from before is missing until the player's next game.
//
// It prints totals only, never a member. Running it again changes nothing.
//
// Usage:
//   node src/scripts/recount-deathroll-players.ts            # preview only
//   node src/scripts/recount-deathroll-players.ts --apply    # write them
// ============================================================

import { MongoClient } from "mongodb";
import { bootstrapEnvironment } from "@rodrigo-barraza/utilities-library/vault";
import { MONGO_DB_NAME } from "#root/constants.ts";
import { recountPlayers } from "#root/commands/utility/deathroll/playerNumbers.ts";

await bootstrapEnvironment();
if (!process.env.MONGO_URI) throw new Error("MONGO_URI is not set");

const apply = process.argv.includes("--apply");
const mongo = await MongoClient.connect(process.env.MONGO_URI);
try {
  const summary = await recountPlayers(mongo.db(MONGO_DB_NAME), apply);
  console.log(`🎲 Deathroll players${apply ? "" : " (DRY RUN — no changes)"}`);
  console.log(`  Players:          ${summary.players}`);
  console.log(`  Already right:    ${summary.alreadyRight}`);
  console.log(
    `  ${apply ? "Corrected:    " : "Would correct:"}    ${summary.corrected}`,
  );
  console.log(`  Without a game:   ${summary.withoutGames}`);
} finally {
  await mongo.close();
}
