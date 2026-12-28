// ============================================================
// LooksJob — the looks' night: tidied, then developed
// ============================================================

import type { Client } from "discord.js";
import type { Document } from "mongodb";

import { runNowAndEveryMidnight } from "#root/jobs/schedule.ts";
import BotSettingsService from "#root/services/BotSettingsService.ts";
import MongoService from "#root/services/MongoService.ts";
import { developLooks } from "#root/services/looks/LookDevelopment.ts";
import { tidyLooks } from "#root/services/looks/LookUpkeep.ts";
import { moveLoreLooks } from "#root/services/looks/LoreLooks.ts";
import TemporalHelpers from "#root/utilities/TemporalHelpers.ts";

const STATE_ID = "looksJob";

interface LooksJobState extends Document {
  _id: string;
  /** The last day whose night was done. */
  day: string;
}

/** One night's work, once a day however often the bot restarts. */
export async function runLooksNight(client: Client): Promise<void> {
  const state =
    MongoService.getDb("local").collection<LooksJobState>("BotState");
  const day = TemporalHelpers.now().toPlainDate().toString();
  const last = await state.findOne({ _id: STATE_ID });
  if (last?.day === day) return;
  await tidyLooks(client);
  for (const guildId of BotSettingsService.get("GUILD_IDS_LOOKS_NOTICED")) {
    await developLooks(guildId);
  }
  await state.updateOne({ _id: STATE_ID }, { $set: { day } }, { upsert: true });
}

const LooksJob = {
  startJob(client: Client) {
    runNowAndEveryMidnight("LooksJob", async () => {
      await moveLoreLooks();
      await runLooksNight(client);
    });
  },
};

export default LooksJob;
