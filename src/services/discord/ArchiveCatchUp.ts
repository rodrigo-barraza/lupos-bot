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
// is to get, however often that has to be tried. A long absence is read a
// stretch at a time and the mark follows, so an interruption costs one
// stretch and never the rest.
//
// A channel closed to the bot does not hold the mark up. It has a mark of
// its own instead, left where the channel was last read, and is read on
// from there once it is open again.
//
// Both start from a mark, never from the newest archived message: one
// write that succeeds after a stall would hide the hole behind it.
// ============================================================

import {
  Collection,
  Events,
  RESTJSONErrorCodes,
  SnowflakeUtil,
} from "discord.js";
import type { Client, GuildTextBasedChannel } from "discord.js";
import type { MongoClient, UpdateFilter } from "mongodb";
import { sleep } from "@rodrigo-barraza/utilities-library";
import { MONGO_DB_NAME } from "#root/constants.ts";
import {
  archivableChannels,
  canReadHistory,
  closedChannelIds,
} from "#root/services/discord/ArchivableChannels.ts";
import {
  keptWriteCount,
  oldestRunningWriteMs,
  takeLostWriteCount,
} from "#root/services/discord/ArchiveWrites.ts";
import { errorMessage } from "#root/services/discord/errors.ts";
import MessageArchive from "#root/services/discord/MessageArchive.ts";
import { ensureUniqueMessageIds } from "#root/services/discord/MessageIdIndex.ts";
import DiscordWrapper from "#root/wrappers/DiscordWrapper.ts";

const HOUR_MS = 60 * 60_000;
const MARK_INTERVAL_MS = 60_000;

/** Read this far behind a mark: a connection may be dead for a while before anyone notices. */
export const OVERLAP_MS = 5 * 60_000;
/** The first mark stands this far behind the newest archived message. */
export const FIRST_LOOKBACK_MS = 24 * HOUR_MS;
/** What is read at a time, and read again after an interruption. */
export const STRETCH_MS = 24 * HOUR_MS;

/** The first rounds outlast the half hour a bad network spell takes... */
export const QUICK_ROUNDS = 6;
export const ROUND_DELAY_MS = 5 * 60_000;
/** ...and later ones go on at this pace until one succeeds. */
export const LATE_ROUND_DELAY_MS = 30 * 60_000;

interface ArchiveState {
  _id: string;
  /** The mark: everything said before it is archived... */
  at: Date;
  /** ...but in these channels, closed to the bot, only up to their own. */
  closedSince?: Record<string, Date>;
}

/** The channels and threads to read, by the id of their server. */
type Listing = Map<string, Collection<string, GuildTextBasedChannel>>;

interface Reading {
  listing: Listing;
  /** Lists that could not be read: what they would name is still missing. */
  unlisted: number;
  fromMs: number;
  /** The channel read on its own, or null when all are read. */
  onlyId: string | null;
  /** Store that all but the closed channels are archived up to `toMs`. */
  moveTo: (
    toMs: number,
    fromMs: number,
    closedIds: Set<string>,
  ) => Promise<void>;
}

const STATE_ID = "archiveMark";

const states = (mongo: MongoClient) =>
  mongo.db(MONGO_DB_NAME).collection<ArchiveState>("BotState");

const updateState = (mongo: MongoClient, update: UpdateFilter<ArchiveState>) =>
  states(mongo).updateOne({ _id: STATE_ID }, update, { upsert: true });

const iso = (ms: number) => new Date(ms).toISOString();

let catchingUp = false;
let catchUpAgain = false;
/** The channels that were closed to the bot when last looked at. */
let closedBefore = new Set<string>();

// ─── Marks ──────────────────────────────────────────────────────

/** When the newest archived message was said, or null in an empty archive. */
async function newestArchivedMs(mongo: MongoClient): Promise<number | null> {
  // By server, which the archive's index begins with.
  const newest = await mongo
    .db(MONGO_DB_NAME)
    .collection("Messages")
    .aggregate<{ newestMs: number | null }>([
      { $sort: { guildId: 1, createdTimestamp: -1 } },
      {
        $group: { _id: "$guildId", newestMs: { $first: "$createdTimestamp" } },
      },
    ])
    .toArray();
  const known = newest.flatMap(({ newestMs }) => newestMs ?? []);
  return known.length > 0 ? Math.max(...known) : null;
}

/** The stored marks; the first one is set, and stored, when there is none. */
async function loadState(mongo: MongoClient): Promise<ArchiveState> {
  const stored = await states(mongo).findOne({ _id: STATE_ID });
  if (stored) return stored;
  const newestMs = await newestArchivedMs(mongo);
  const lastKnownMs = Math.min(newestMs ?? Infinity, Date.now());
  const at = new Date(lastKnownMs - FIRST_LOOKBACK_MS);
  await updateState(mongo, { $setOnInsert: { at } });
  console.log(
    `🗄️ [ArchiveCatchUp] First run: the archive is read on from ${at.toISOString()}. An older hole in it needs a rescrape.`,
  );
  return { _id: STATE_ID, at };
}

/** Leave a mark for each closed channel; one that stands already stays. */
function closedMarks(closedIds: Set<string>, ms: number) {
  const marks = [...closedIds].map((id) => [`closedSince.${id}`, new Date(ms)]);
  return marks.length > 0 ? { $min: Object.fromEntries(marks) } : {};
}

function findClosed(client: Client): Set<string> {
  return new Set([...client.guilds.cache.values()].flatMap(closedChannelIds));
}

// ─── Reading back ───────────────────────────────────────────────

/** Whether the channel can hold anything said in this stretch. */
function mayHold(
  channel: GuildTextBasedChannel,
  fromMs: number,
  toMs: number | null,
): boolean {
  if (channel.lastMessageId === null) return false;
  if (SnowflakeUtil.timestampFrom(channel.lastMessageId) < fromMs) return false;
  return toMs === null || SnowflakeUtil.timestampFrom(channel.id) < toMs;
}

/** The id a message said at this moment would have at the least. */
const firstIdAt = (ms: number) =>
  SnowflakeUtil.generate({
    timestamp: ms,
    increment: 0n,
    processId: 0n,
    workerId: 0n,
  }).toString();

/** Archive what was said from `fromMs` until `toMs`, or until now. */
async function readStretch(
  client: Client,
  mongo: MongoClient,
  listing: Listing,
  fromMs: number,
  toMs: number | null,
): Promise<{ failures: number; closedIds: Set<string> }> {
  let saved = 0;
  let failures = 0;
  const closedIds = new Set<string>();
  for (const [guildId, listed] of listing) {
    const channels = listed.filter((channel) => mayHold(channel, fromMs, toMs));
    if (channels.size === 0) continue;
    const result = await MessageArchive.fetchAndSaveAllServerMessages(
      client,
      mongo,
      guildId,
      {
        channels,
        // Pages go backwards in time, so a stretch is entered at its end.
        resumePoints:
          toMs === null
            ? null
            : channels.map(({ id }) => ({
                channelId: id,
                lastMessageId: firstIdAt(toMs),
              })),
        dateLimit: iso(fromMs),
        autoResume: false,
        concurrencyLimit: 3,
      },
    );
    saved += result?.totalMessagesSaved ?? 0;
    failures += result?.retryableErrors ?? 1;
    for (const id of result?.closedChannelIds ?? []) closedIds.add(id);
  }
  console.log(
    `🗄️ [ArchiveCatchUp] ${saved} missed message(s) archived from ${iso(fromMs)} to ${toMs === null ? "now" : iso(toMs)}, ${failures} failure(s) to try again`,
  );
  return { failures, closedIds };
}

/** Read on until now, a stretch at a time. "closed" is only for `onlyId`. */
async function readOn(
  client: Client,
  mongo: MongoClient,
  { listing, unlisted, fromMs: firstMs, onlyId, moveTo }: Reading,
): Promise<"whole" | "failed" | "closed"> {
  for (let fromMs = firstMs; ; fromMs += STRETCH_MS) {
    const nowMs = Date.now();
    const endMs = fromMs + STRETCH_MS;
    const isLast = endMs >= nowMs;
    const { failures, closedIds } = await readStretch(
      client,
      mongo,
      listing,
      fromMs,
      // The last one has no end: this clock may be behind Discord's.
      isLast ? null : endMs,
    );
    if (onlyId && closedIds.has(onlyId)) return "closed";
    if (failures + unlisted > 0 || keptWriteCount() > 0) return "failed";
    await moveTo(isLast ? nowMs : endMs, fromMs, closedIds);
    if (isLast) return "whole";
  }
}

/** Read every channel on from the mark, which follows. */
async function readFromMark(
  client: Client,
  mongo: MongoClient,
  { at }: ArchiveState,
): Promise<boolean> {
  const fromMs = at.getTime() - OVERLAP_MS;
  const closed = findClosed(client);
  closedBefore = closed;
  const listing: Listing = new Map();
  let unlisted = 0;
  for (const guild of client.guilds.cache.values()) {
    // Discord lists no channels of a server that is down on its side.
    if (guild.available === false) {
      unlisted++;
      continue;
    }
    listing.set(
      guild.id,
      await archivableChannels(guild, new Date(fromMs), () => unlisted++),
    );
  }
  const outcome = await readOn(client, mongo, {
    listing,
    unlisted,
    fromMs,
    onlyId: null,
    moveTo: async (toMs, sinceMs, closedIds) => {
      await updateState(mongo, {
        $set: { at: new Date(toMs) },
        ...closedMarks(new Set([...closed, ...closedIds]), sinceMs),
      });
    },
  });
  return outcome === "whole";
}

/**
 * A channel as Discord knows it now: what the cache holds of one that was
 * closed is as old as the closing. Null while it is closed.
 */
async function openChannel(
  client: Client,
  channelId: string,
): Promise<GuildTextBasedChannel | "deleted" | null> {
  const cached = client.channels.cache.get(channelId);
  if (cached && !cached.isDMBased() && !canReadHistory(cached)) return null;
  try {
    const channel = (await client.channels.fetch(channelId, {
      force: true,
    })) as GuildTextBasedChannel | null;
    return channel && canReadHistory(channel) ? channel : null;
  } catch (error: unknown) {
    if (
      (error as { code?: number }).code === RESTJSONErrorCodes.UnknownChannel
    ) {
      return "deleted";
    }
    if ((error as { status?: number }).status === 403) return null;
    throw error;
  }
}

/** Read one channel and its threads on from the mark it was left with. */
async function readReopened(
  client: Client,
  mongo: MongoClient,
  channelId: string,
  since: Date,
): Promise<boolean> {
  const mark = `closedSince.${channelId}`;
  const channel = await openChannel(client, channelId);
  if (!channel) return true;
  if (channel !== "deleted") {
    const fromMs = since.getTime() - OVERLAP_MS;
    let unlisted = 0;
    const channels = channel.isThread()
      ? new Collection([[channelId, channel as GuildTextBasedChannel]])
      : await archivableChannels(
          channel.guild,
          new Date(fromMs),
          () => unlisted++,
          channelId,
        );
    const outcome = await readOn(client, mongo, {
      listing: new Map([[channel.guild.id, channels]]),
      unlisted,
      fromMs,
      onlyId: channelId,
      moveTo: async (toMs, sinceMs, closedIds) => {
        await updateState(mongo, {
          $set: { [mark]: new Date(toMs) },
          ...closedMarks(closedIds, sinceMs),
        });
      },
    });
    if (outcome !== "whole") return outcome === "closed";
  }
  await updateState(mongo, { $unset: { [mark]: "" } });
  return true;
}

/** Everything from the marks to now. Returns whether nothing is missing. */
async function runRound(client: Client, mongo: MongoClient): Promise<boolean> {
  const state = await loadState(mongo);
  let isWhole = await readFromMark(client, mongo, state);
  for (const [id, since] of Object.entries(state.closedSince ?? {})) {
    if (!(await readReopened(client, mongo, id, since))) isWhole = false;
  }
  return isWhole;
}

/** Rounds until one gets everything; each begins where the marks stand. */
async function readBack(client: Client, mongo: MongoClient): Promise<void> {
  for (let round = 1; ; round++) {
    try {
      if (await runRound(client, mongo)) return;
    } catch (error: unknown) {
      console.warn(
        `⚠️ [ArchiveCatchUp] Round ${round} failed: ${errorMessage(error)}`,
      );
    }
    await sleep(round < QUICK_ROUNDS ? ROUND_DELAY_MS : LATE_ROUND_DELAY_MS);
  }
}

/** Read back to the marks, which wait until this is done. */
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
  const closed = findClosed(client);
  const hasReopened = [...closedBefore].some((id) => !closed.has(id));
  if (takeLostWriteCount() > 0 || hasReopened) {
    await catchUp(client, mongo);
    return;
  }
  const at = new Date(Math.min(Date.now(), oldestRunningWriteMs() ?? Infinity));
  try {
    // A channel closed since the last look was heard until then at least.
    const { at: lastAt } = await loadState(mongo);
    await updateState(mongo, {
      $set: { at },
      ...closedMarks(closed, lastAt.getTime()),
    });
    closedBefore = closed;
  } catch (error: unknown) {
    console.warn(`⚠️ [ArchiveCatchUp] Mark not moved: ${errorMessage(error)}`);
  }
}

/**
 * Leave the marks of channels that just closed. One may open again before
 * moveMark looks, and what was said in between is never heard of.
 */
export async function noteClosed(
  client: Client,
  mongo: MongoClient,
): Promise<void> {
  const closed = findClosed(client);
  if ([...closed].every((id) => closedBefore.has(id))) return;
  closedBefore = new Set([...closedBefore, ...closed]);
  try {
    const { at } = await loadState(mongo);
    await updateState(mongo, closedMarks(closed, at.getTime()));
  } catch (error: unknown) {
    console.warn(
      `⚠️ [ArchiveCatchUp] Closed channels not noted: ${errorMessage(error)}`,
    );
  }
}

const ArchiveCatchUp = {
  /**
   * Store the first mark. Called before the login: a live message would be
   * the newest archived one, and hide the absence before it.
   */
  async prepare(mongo: MongoClient): Promise<void> {
    await loadState(mongo);
  },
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
    // What can close a channel: its own settings, a role, the bot's roles.
    client.on(Events.ChannelUpdate, () => void noteClosed(client, mongo));
    client.on(Events.GuildRoleUpdate, () => void noteClosed(client, mongo));
    client.on(Events.GuildRoleDelete, () => void noteClosed(client, mongo));
    client.on(Events.GuildMemberUpdate, (_before, { id }) => {
      if (id === client.user?.id) void noteClosed(client, mongo);
    });
    setInterval(() => void moveMark(client, mongo), MARK_INTERVAL_MS).unref?.();
    await catchUp(client, mongo);
  },
};

export default ArchiveCatchUp;
