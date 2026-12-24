#!/usr/bin/env node
// ============================================================
// Clean Old Highlights
// ============================================================
// Finds the cards in #highlights that still show a deleted message, quote
// one, or come from a channel that @everyone cannot read, and counts them
// by reason. Contents, names and ids are never printed.
//
// Usage, where the bot runs:
//   node src/scripts/clean-old-highlights.ts            # count only
//   node src/scripts/clean-old-highlights.ts --apply    # remove or redraw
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
const { cleanHighlights } =
  await import("#root/services/discord/HighlightCleanup.ts");

const apply = process.argv.includes("--apply");
// Requests only: a second gateway session would answer members twice.
const client = new Client({ intents: [] });
client.rest.setToken(config.LUPOS_TOKEN!);
const mongo = await MongoService.createClient("local", config.DATABASE_URL!);
try {
  const guild = await client.guilds.fetch(config.GUILD_ID_PRIMARY!);
  await guild.channels.fetch();

  const counts = await cleanHighlights(client, { apply });
  const { messageDeleted, messagePrivate, quoteDeleted, quotePrivate } =
    counts.faults;
  const [removed, redrawn] = apply
    ? ["removed", "redrawn without the quote"]
    : ["to remove", "to redraw without the quote"];
  console.log(`${counts.cards} card(s) looked at`);
  console.log(`${messageDeleted} ${removed}: the message was deleted`);
  console.log(
    `${messagePrivate} ${removed}: not everyone can read its channel`,
  );
  console.log(`${quoteDeleted} ${redrawn}: the message quoted was deleted`);
  console.log(`${quotePrivate} ${redrawn}: not everyone can read the quote`);
  console.log(`${counts.ageRestricted} left: from age-restricted channels`);
  console.log(`${counts.failed} not settled: run this again`);
  if (!apply) console.log("Nothing was changed. Add --apply to do it.");
} finally {
  await client.destroy();
  await mongo.close();
}
