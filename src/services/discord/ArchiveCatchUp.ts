// ============================================================
// ArchiveCatchUp — archive what was said while the bot could not hear
// ============================================================
// While everything reaches the archive, a mark is stored every minute: the
// archive is whole up to here. After a restart, a gateway session that had
// to start over, or writes that were lost, every channel with something
// newer than the mark is read back to it and saved again. Saves are
// upserts, so what is already there is only refreshed.
//
// It reads from the mark, never from the newest archived message: one
// write that succeeds after a stall would hide the hole behind it.
// ============================================================

import { Events, SnowflakeUtil } from "discord.js";
import type { Client, Guild } from "discord.js";
import type { MongoClient } from "mongodb";
import { sleep } from "@rodrigo-barraza/utilities-library";
import { MONGO_DB_NAME } from "#root/constants.ts";
import {
  keptWriteCount,
  takeLostWriteCount,
} from "#root/services/discord/ArchiveWrites.ts";
import { errorMessage } from "#root/services/discord/errors.ts";
import MessageArchive from "#root/services/discord/MessageArchive.ts";
import DiscordWrapper from "#root/wrappers/DiscordWrapper.ts";

const HOUR_MS = 60 * 60_000;
const MARK_INTERVAL_MS = 60_000;

/** Read this far behind the mark: slow saves, and a connection already dead before anyone noticed. */
export const OVERLAP_MS = 5 * 60_000;
/** How far back to read while no mark was ever stored... */
export const FIRST_LOOKBACK_MS = 24 * HOUR_MS;
/** ...and the most a catch-up reads; a longer absence needs a rescrape. */
export const MAX_LOOKBACK_MS = 7 * 24 * HOUR_MS;
/** The busiest channels first, should a server have more active ones. */
const MAX_CHANNELS_PER_GUILD = 100;

/** Together they outlast the half hour a bad network spell takes. */
export const MAX_ROUNDS = 6;
export const ROUND_DELAY_MS = 5 * 60_000;

interface ArchiveMark {
  _id: string;
  at: Date;
}

const MARK_ID = "archiveMark";

const markCollection = (mongo: MongoClient) =>
  mongo.db(MONGO_DB_NAME).collection<ArchiveMark>("BotState");

let catchingUp = false;
let catchUpAgain = false;

async function catchUpStartMs(mongo: MongoClient): Promise<number> {
  const mark = await markCollection(mongo).findOne({ _id: MARK_ID });
  const now = Date.now();
  if (!mark) return now - FIRST_LOOKBACK_MS;
  return Math.max(mark.at.getTime() - OVERLAP_MS, now - MAX_LOOKBACK_MS);
}

/** Channels and threads with a message since then, the newest first. */
function activeChannelIds(guild: Guild, sinceMs: number): string[] {
  const active: { id: string; lastMs: number }[] = [];
  for (const channel of guild.channels.cache.values()) {
    if (!channel.isTextBased() || !channel.lastMessageId) continue;
    const lastMs = SnowflakeUtil.timestampFrom(channel.lastMessageId);
    if (lastMs >= sinceMs && channel.viewable) {
      active.push({ id: channel.id, lastMs });
    }
  }
  return active
    .sort((a, b) => b.lastMs - a.lastMs)
    .slice(0, MAX_CHANNELS_PER_GUILD)
    .map(({ id }) => id);
}

/** Read every active channel back to the mark. Returns the errors met. */
async function runRound(client: Client, mongo: MongoClient): Promise<number> {
  const sinceMs = await catchUpStartMs(mongo);
  let saved = 0;
  let errors = 0;
  for (const guild of client.guilds.cache.values()) {
    const channelIds = activeChannelIds(guild, sinceMs);
    if (channelIds.length === 0) continue;
    const result = await MessageArchive.fetchAndSaveAllServerMessages(
      client,
      mongo,
      guild.id,
      {
        channelIds,
        dateLimit: new Date(sinceMs).toISOString(),
        autoResume: false,
        cachedChannelsOnly: true,
        concurrencyLimit: 3,
      },
    );
    saved += result?.totalMessagesSaved ?? 0;
    errors += result?.totalErrors ?? 0;
  }
  console.log(
    `🗄️ [ArchiveCatchUp] ${saved} missed message(s) archived since ${new Date(sinceMs).toISOString()}, ${errors} error(s)`,
  );
  return errors;
}

async function runRounds(client: Client, mongo: MongoClient): Promise<void> {
  for (let round = 1; ; round++) {
    try {
      if ((await runRound(client, mongo)) === 0) return;
    } catch (error: unknown) {
      console.warn(
        `⚠️ [ArchiveCatchUp] Round ${round} failed: ${errorMessage(error)}`,
      );
    }
    if (round >= MAX_ROUNDS) {
      console.error(
        "❌ [ArchiveCatchUp] Some messages stay missing: run a rescrape from the date above",
      );
      return;
    }
    await sleep(ROUND_DELAY_MS);
  }
}

/** Read back to the mark, which stands still until this is done. */
export async function catchUp(
  client: Client,
  mongo: MongoClient,
): Promise<void> {
  catchUpAgain = true;
  if (catchingUp) return;
  catchingUp = true;
  try {
    while (catchUpAgain) {
      catchUpAgain = false;
      await runRounds(client, mongo);
    }
  } finally {
    catchingUp = false;
  }
}

/** Move the mark to now, unless something said may not be archived yet. */
export async function moveMark(
  client: Client,
  mongo: MongoClient,
): Promise<void> {
  if (catchingUp || keptWriteCount() > 0) return;
  if (DiscordWrapper.getGatewayDownSinceMs("lupos") !== null) return;
  if (takeLostWriteCount() > 0) {
    await catchUp(client, mongo);
    return;
  }
  try {
    await markCollection(mongo).updateOne(
      { _id: MARK_ID },
      { $set: { at: new Date() } },
      { upsert: true },
    );
  } catch (error: unknown) {
    console.warn(`⚠️ [ArchiveCatchUp] Mark not moved: ${errorMessage(error)}`);
  }
}

const ArchiveCatchUp = {
  /**
   * Catch up once, then keep the mark moving. Called from ClientReady,
   * which comes after the first ShardReady: any later one is a session
   * that started over, and Discord replays nothing for those.
   */
  async start(client: Client, mongo: MongoClient): Promise<void> {
    client.on(Events.ShardReady, () => void catchUp(client, mongo));
    setInterval(() => void moveMark(client, mongo), MARK_INTERVAL_MS).unref?.();
    await catchUp(client, mongo);
  },
};

export default ArchiveCatchUp;
