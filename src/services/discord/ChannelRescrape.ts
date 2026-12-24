// ============================================================
// ChannelRescrape — the rescrape:channels command
// ============================================================
// Reads whole servers again and ends the process: with 0 only when every
// message that Discord gave out is in the archive, so whoever started it
// need not read the log to know.
// ============================================================

import type { Client } from "discord.js";
import type { MongoClient } from "mongodb";
import { errorMessage } from "#root/services/discord/errors.ts";
import MessageArchive from "#root/services/discord/MessageArchive.ts";
import { shutDown } from "#root/services/GracefulShutdown.ts";

interface RescrapeOptions {
  localMongo: MongoClient;
  channelIds?: string[] | null;
  guildIds?: string[] | null;
  dateLimit?: string | null;
}

/**
 * Rescrape one server. Returns what went wrong, or null, and takes the
 * channels it has off `missingIds`.
 */
async function rescrapeGuild(
  client: Client,
  guildId: string,
  { localMongo, channelIds }: RescrapeOptions,
  dateLimit: string,
  missingIds: Set<string>,
): Promise<string | null> {
  // Discord lists no channels of a server that is down on its side.
  if (client.guilds.cache.get(guildId)?.available === false) {
    return "Discord has it down";
  }
  try {
    const result = await MessageArchive.fetchAndSaveAllServerMessages(
      client,
      localMongo,
      guildId,
      {
        channelIds,
        dateLimit,
        autoResume: false,
        forceUpdate: true,
      },
    );
    if (!result) return "the bot is not in it";
    for (const id of result.foundChannelIds) missingIds.delete(id);
    if (channelIds && result.closedChannelIds.length > 0) {
      return `closed to the bot: ${result.closedChannelIds.join(", ")}`;
    }
    return result.totalErrors > 0 ? `${result.totalErrors} error(s)` : null;
  } catch (error: unknown) {
    return errorMessage(error);
  }
}

export async function rescrapeChannels(
  client: Client,
  options: RescrapeOptions,
): Promise<void> {
  const { channelIds } = options;
  const dateLimit = options.dateLimit ?? "2025-01-01";
  const guildIds = options.guildIds ?? [...client.guilds.cache.keys()];
  const missingIds = new Set(channelIds);
  const incomplete: string[] = [];
  for (const guildId of guildIds) {
    const name = `"${client.guilds.cache.get(guildId)?.name ?? guildId}" (${guildId})`;
    console.log(
      `[rescrape:channels] Rescraping guild ${name} — ${channelIds ? `${channelIds.length} channel(s)` : "all channels"} | dateLimit: ${dateLimit}`,
    );
    const problem = await rescrapeGuild(
      client,
      guildId,
      options,
      dateLimit,
      missingIds,
    );
    if (problem) incomplete.push(`${name}: ${problem}`);
  }
  for (const id of missingIds) {
    incomplete.push(`channel ${id}: no server read has it`);
  }
  if (incomplete.length > 0) {
    console.error(
      `❌ [rescrape:channels] Incomplete, run it again for:\n  ${incomplete.join("\n  ")}`,
    );
  }
  await shutDown(
    incomplete.length > 0 ? "Rescrape incomplete" : "Rescrape complete",
    incomplete.length > 0 ? 1 : 0,
    null,
  );
}
