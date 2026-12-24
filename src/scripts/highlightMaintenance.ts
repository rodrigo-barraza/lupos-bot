// ============================================================
// Highlight Maintenance — a script's connection to #highlights
// ============================================================
// Shared by the scripts that look through the cards in #highlights. The
// environment is read first, so a script imports the services it calls only
// after this module.
// ============================================================

import { bootstrapEnvironment } from "@rodrigo-barraza/utilities-library/vault";
import { Client } from "discord.js";
import type { MaintenanceOptions } from "#root/services/discord/HighlightCleanup.ts";

await bootstrapEnvironment();
const { default: config } = await import("#root/config.ts");
const { default: MongoService } =
  await import("#root/services/MongoService.ts");
const { loadWithoutGateway } =
  await import("#root/services/discord/HighlightCleanup.ts");

/** Runs `work`, which changes nothing without --apply, and says so. */
export async function maintainHighlights(
  work: (client: Client, options: MaintenanceOptions) => Promise<void>,
): Promise<void> {
  const apply = process.argv.includes("--apply");
  // Requests only: a second gateway session would answer members twice.
  const client = new Client({ intents: [] });
  client.rest.setToken(config.LUPOS_TOKEN!);
  const mongo = await MongoService.createClient("local", config.DATABASE_URL!);
  try {
    const refresh = await loadWithoutGateway(client, config.GUILD_ID_PRIMARY!);
    await work(client, { apply, refresh });
    if (!apply) console.log("Nothing was changed. Add --apply to do it.");
  } finally {
    await client.destroy();
    await mongo.close();
  }
}
