// ============================================================
// ArchiveCatchUp — archive what was said while the bot could not hear
// ============================================================
// While everything reaches the archive, a mark is stored every minute: the
// archive is whole up to here. After a restart, a gateway session that had
// to start over, or writes that were lost, every channel with something
// newer than the mark is read back to it and saved again. Saves are
// upserts, so what is already there is only refreshed.
//
// The mark never passes unfinished work. It waits behind a save that is
// still running, and stands still until a read back got everything there
// is to get, however often that has to be tried.
//
// It reads from the mark, never from the newest archived message: one
// write that succeeds after a stall would hide the hole behind it.
// ============================================================

import { Events, SnowflakeUtil } from "discord.js";
import type { Client, GuildTextBasedChannel } from "discord.js";
import type { MongoClient } from "mongodb";
import { sleep } from "@rodrigo-barraza/utilities-library";
import { MONGO_DB_NAME } from "#root/constants.ts";
import {
  keptWriteCount,
  oldestRunningWriteMs,
  takeLostWriteCount,
} from "#root/services/discord/ArchiveWrites.ts";
import { errorMessage } from "#root/services/discord/errors.ts";
import MessageArchive, {
  archivableChannels,
} from "#root/services/discord/MessageArchive.ts";
import { ensureUniqueMessageIds } from "#root/services/discord/MessageIdIndex.ts";
import DiscordWrapper from "#root/wrappers/DiscordWrapper.ts";

const HOUR_MS = 60 * 60_000;
const MARK_INTERVAL_MS = 60_000;

/** Read this far behind the mark: a connection may be dead for a while before anyone notices. */
export const OVERLAP_MS = 5 * 60_000;
/** How far back to read while no mark was ever stored... */
export const FIRST_LOOKBACK_MS = 24 * HOUR_MS;
/** ...and the most a catch-up reads; a longer absence needs a rescrape. */
export const MAX_LOOKBACK_MS = 7 * 24 * HOUR_MS;

/** The first rounds outlast the half hour a bad network spell takes... */
export const QUICK_ROUNDS = 6;
export const ROUND_DELAY_MS = 5 * 60_000;
/** ...and later ones go on at this pace until one succeeds. */
export const LATE_ROUND_DELAY_MS = 30 * 60_000;

interface ArchiveMark {
  _id: string;
  at: Date;
}

const MARK_ID = "archiveMark";

const markCollection = (mongo: MongoClient) =>
  mongo.db(MONGO_DB_NAME).collection<ArchiveMark>("BotState");

const iso = (ms: number) => new Date(ms).toISOString();

let catchingUp = false;
let catchUpAgain = false;

async function catchUpStartMs(mongo: MongoClient): Promise<number> {
  const mark = await markCollection(mongo).findOne({ _id: MARK_ID });
  const nowMs = Date.now();
  if (!mark) {
    const firstMs = nowMs - FIRST_LOOKBACK_MS;
    console.warn(
      `⚠️ [ArchiveCatchUp] First run: nothing said before ${iso(firstMs)} is checked. A rescrape covers it.`,
    );
    return firstMs;
  }
  const markMs = mark.at.getTime() - OVERLAP_MS;
  const limitMs = nowMs - MAX_LOOKBACK_MS;
  if (markMs < limitMs) {
    console.error(
      `❌ [ArchiveCatchUp] Not read back: what was said from ${iso(markMs)} to ${iso(limitMs)}. Rescrape from the first date to cover it.`,
    );
  }
  return Math.max(markMs, limitMs);
}

function saidSomethingSince(
  channel: GuildTextBasedChannel,
  sinceMs: number,
): boolean {
  return (
    channel.lastMessageId !== null &&
    SnowflakeUtil.timestampFrom(channel.lastMessageId) >= sinceMs
  );
}

/**
 * Read every channel and thread with something new back to `sinceMs`.
 * Returns how much failed that another round could still get.
 */
async function runRound(
  client: Client,
  mongo: MongoClient,
  sinceMs: number,
): Promise<number> {
  let saved = 0;
  let failures = 0;
  for (const guild of client.guilds.cache.values()) {
    // Discord lists no channels of a server that is down on its side.
    if (guild.available === false) {
      failures++;
      continue;
    }
    const since = new Date(sinceMs);
    const listed = await archivableChannels(guild, since, () => failures++);
    const channels = listed.filter((channel) =>
      saidSomethingSince(channel, sinceMs),
    );
    if (channels.size === 0) continue;
    const result = await MessageArchive.fetchAndSaveAllServerMessages(
      client,
      mongo,
      guild.id,
      {
        channels,
        dateLimit: since.toISOString(),
        autoResume: false,
        concurrencyLimit: 3,
      },
    );
    saved += result?.totalMessagesSaved ?? 0;
    failures += result?.retryableErrors ?? 1;
  }
  console.log(
    `🗄️ [ArchiveCatchUp] ${saved} missed message(s) archived since ${iso(sinceMs)}, ${failures} failure(s) to try again`,
  );
  return failures;
}

/** Rounds from one and the same moment on, until one gets everything. */
async function readBack(client: Client, mongo: MongoClient): Promise<void> {
  let sinceMs: number | null = null;
  for (let round = 1; ; round++) {
    try {
      sinceMs ??= await catchUpStartMs(mongo);
      if ((await runRound(client, mongo, sinceMs)) === 0) return;
    } catch (error: unknown) {
      console.warn(
        `⚠️ [ArchiveCatchUp] Round ${round} failed: ${errorMessage(error)}`,
      );
    }
    await sleep(round < QUICK_ROUNDS ? ROUND_DELAY_MS : LATE_ROUND_DELAY_MS);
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
      await readBack(client, mongo);
    }
  } finally {
    catchingUp = false;
  }
}

/** Move the mark up to the oldest thing said that may not be archived yet. */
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
  const at = new Date(Math.min(Date.now(), oldestRunningWriteMs() ?? Infinity));
  try {
    await markCollection(mongo).updateOne(
      { _id: MARK_ID },
      { $set: { at } },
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
    // From here on history scans and live events write side by side.
    try {
      await ensureUniqueMessageIds(mongo);
    } catch (error: unknown) {
      console.error(
        `⚠️ [ArchiveCatchUp] Message id index not ensured: ${errorMessage(error)}`,
      );
    }
    client.on(Events.ShardReady, () => void catchUp(client, mongo));
    setInterval(() => void moveMark(client, mongo), MARK_INTERVAL_MS).unref?.();
    await catchUp(client, mongo);
  },
};

export default ArchiveCatchUp;
