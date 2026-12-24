#!/usr/bin/env node
// ============================================================
// Refill Highlights
// ============================================================
// Finds the cards in #highlights that show nothing because Discord withheld
// the message when they were posted, and draws them again from the message
// as it can be read now. Counts only; contents and ids are never printed.
//
// Usage, where the bot runs:
//   node src/scripts/refill-highlights.ts            # count only
//   node src/scripts/refill-highlights.ts --apply    # draw them again
//
// It asks Discord about every card, one after the other: minutes, for some
// hundreds. The bot may keep running, and running this again is safe.
// ============================================================

import { bootstrapEnvironment } from "@rodrigo-barraza/utilities-library/vault";
import { Client } from "discord.js";

// Before the imports below, which read the environment.
await bootstrapEnvironment();
const { default: config } = await import("#root/config.ts");
const { default: MongoService } =
  await import("#root/services/MongoService.ts");
const { loadWithoutGateway } =
  await import("#root/services/discord/HighlightCleanup.ts");
const { refillHighlights } =
  await import("#root/services/discord/HighlightRefill.ts");

const apply = process.argv.includes("--apply");
// Requests only: a second gateway session would answer members twice.
const client = new Client({ intents: [] });
client.rest.setToken(config.LUPOS_TOKEN!);
const mongo = await MongoService.createClient("local", config.DATABASE_URL!);
try {
  await loadWithoutGateway(client, config.GUILD_ID_PRIMARY!);
  const { cards, blank, refilled, failed } = await refillHighlights(client, {
    apply,
  });
  console.log(`${cards} card(s) looked at, ${blank} blank`);
  console.log(
    `${refilled} ${apply ? "drawn again" : "to draw again"}; the rest have nothing that may be shown`,
  );
  console.log(`${failed} not settled: run this again`);
  if (!apply) console.log("Nothing was changed. Add --apply to do it.");
} finally {
  await client.destroy();
  await mongo.close();
}
