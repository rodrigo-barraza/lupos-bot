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
// What cannot be read does not hold the mark up: a channel closed to the
// bot, a server that is down on Discord's side, a list of threads that is
// refused although the bot should see it. It has a mark of its own
// instead, left where it was last read, and is read on from there once
// that works again.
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
import type { Client, Guild, GuildTextBasedChannel } from "discord.js";
import type { MongoClient, UpdateFilter } from "mongodb";
import { sleep } from "@rodrigo-barraza/utilities-library";
import { MONGO_DB_NAME } from "#root/constants.ts";
import {
  archivableChannels,
  canReadHistory,
  closedChannelIds,
  GUILD_PREFIX,
  isAccessRefused,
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
  /** ...but in what was closed to the bot, by its key, only up to its own. */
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

// A mark's key is the id of a channel, or that of a server after
// GUILD_PREFIX. With this in front it stands for the threads of that
// channel, or the active ones of that server, that could not be listed.
const THREADS_PREFIX = "threads-";

const states = (mongo: MongoClient) =>
  mongo.db(MONGO_DB_NAME).collection<ArchiveState>("BotState");

const updateState = (mongo: MongoClient, update: UpdateFilter<ArchiveState>) =>
  states(mongo).updateOne({ _id: STATE_ID }, update, { upsert: true });

const iso = (ms: number) => new Date(ms).toISOString();

let catchingUp = false;
let catchUpAgain = false;
/** The channels and servers that were closed to the bot when last looked at. */
let closedBefore = new Set<string>();
/** When moveMark tries one again that looks open but could not be read. */
const retries = new Map<string, { dueMs: number; pauseMs: number }>();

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

/** Leave a mark for each closed one; one that stands already stays. */
function closedMarks(closedIds: Iterable<string>, ms: number) {
  const marks = [...closedIds].map((id) => [`closedSince.${id}`, new Date(ms)]);
  return marks.length > 0 ? { $min: Object.fromEntries(marks) } : {};
}

function findClosed(client: Client): Set<string> {
  const closed = [...client.guilds.cache.values()].flatMap((guild) => [
    ...(guild.available === false ? [GUILD_PREFIX + guild.id] : []),
    ...closedChannelIds(guild),
  ]);
  return new Set(closed);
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
  const refused = new Set<string>();
  let unlisted = 0;
  for (const guild of client.guilds.cache.values()) {
    if (closed.has(GUILD_PREFIX + guild.id)) continue;
    listing.set(
      guild.id,
      await archivableChannels(guild, new Date(fromMs), (refusedPlace) => {
        if (refusedPlace) refused.add(THREADS_PREFIX + refusedPlace);
        else unlisted++;
      }),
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
        ...closedMarks([...closed, ...refused, ...closedIds], sinceMs),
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
    if (isAccessRefused(error)) return null;
    throw error;
  }
}

/** The same for a server; one the bot has left counts as deleted. */
function openGuild(client: Client, guildId: string): Guild | "deleted" | null {
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return "deleted";
  return guild.available === false ? null : guild;
}

/** Read what a mark stands for on from it: a server, a channel, or threads. */
async function readReopened(
  client: Client,
  mongo: MongoClient,
  id: string,
): Promise<"whole" | "failed" | "closed"> {
  const mark = `closedSince.${id}`;
  // Looked up now: reading another one may have set this one back.
  const since = (await loadState(mongo)).closedSince?.[id];
  if (!since) return "whole";
  const isThreadList = id.startsWith(THREADS_PREFIX);
  const placeId = isThreadList ? id.slice(THREADS_PREFIX.length) : id;
  const place = placeId.startsWith(GUILD_PREFIX)
    ? openGuild(client, placeId.slice(GUILD_PREFIX.length))
    : await openChannel(client, placeId);
  if (!place) return "closed";
  if (place !== "deleted") {
    const fromMs = since.getTime() - OVERLAP_MS;
    const refused = new Set<string>();
    let unlisted = 0;
    const [guild, channel] = "guild" in place ? [place.guild, place] : [place];
    // A server's closed channels are not read here, so its mark becomes theirs.
    const findLeftOut = () => (channel ? [] : closedChannelIds(guild));
    const leftOut = findLeftOut();
    const onlyId = channel || isThreadList ? placeId : null;
    const listed = channel?.isThread()
      ? new Collection([[channel.id, channel as GuildTextBasedChannel]])
      : await archivableChannels(
          guild,
          new Date(fromMs),
          (refusedPlace) => {
            if (refusedPlace) refused.add(THREADS_PREFIX + refusedPlace);
            else unlisted++;
          },
          onlyId,
        );
    // Still refused, or closed while its threads were listed.
    if (refused.has(id) || (channel && !canReadHistory(channel))) {
      return "closed";
    }
    const channels = isThreadList
      ? listed.filter((entry) => entry.isThread())
      : listed;
    const outcome = await readOn(client, mongo, {
      listing: new Map([[guild.id, channels]]),
      unlisted,
      fromMs,
      onlyId,
      moveTo: async (toMs, sinceMs, closedIds) => {
        await updateState(mongo, {
          $set: { [mark]: new Date(toMs) },
          ...closedMarks(
            [...leftOut, ...findLeftOut(), ...refused, ...closedIds],
            sinceMs,
          ),
        });
      },
    });
    if (outcome !== "whole") return outcome;
  }
  await updateState(mongo, { $unset: { [mark]: "" } });
  retries.delete(id);
  return "whole";
}

/**
 * Try the marks whose channel or server looks open: a refusal that ends is
 * announced by nothing. Each waits longer after every try, up to an hour.
 */
async function retryMarks(
  client: Client,
  mongo: MongoClient,
  { closedSince = {} }: ArchiveState,
  closed: Set<string>,
): Promise<void> {
  for (const id of Object.keys(closedSince)) {
    const last = retries.get(id);
    if (closed.has(id) || Date.now() < (last?.dueMs ?? 0)) continue;
    const pauseMs = Math.min(2 * (last?.pauseMs ?? MARK_INTERVAL_MS), HOUR_MS);
    retries.set(id, { dueMs: Date.now() + pauseMs, pauseMs });
    try {
      await readReopened(client, mongo, id);
    } catch (error: unknown) {
      console.warn(
        `⚠️ [ArchiveCatchUp] ${id} not read on: ${errorMessage(error)}`,
      );
    }
  }
}

/** Everything from the marks to now. Returns whether nothing is missing. */
async function runRound(client: Client, mongo: MongoClient): Promise<boolean> {
  const state = await loadState(mongo);
  let isWhole = await readFromMark(client, mongo, state);
  for (const id of Object.keys(state.closedSince ?? {})) {
    const outcome = await readReopened(client, mongo, id);
    if (outcome === "failed") isWhole = false;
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
  await readAlone(client, mongo);
}

/** One read at a time; a catch-up asked for meanwhile comes after it. */
async function readAlone(
  client: Client,
  mongo: MongoClient,
  readFirst?: () => Promise<void>,
): Promise<void> {
  if (catchingUp) return;
  catchingUp = true;
  try {
    await readFirst?.();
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
    const state = await loadState(mongo);
    await updateState(mongo, {
      $set: { at },
      ...closedMarks(closed, state.at.getTime()),
    });
    closedBefore = closed;
    await readAlone(client, mongo, () =>
      retryMarks(client, mongo, state, closed),
    );
  } catch (error: unknown) {
    console.warn(`⚠️ [ArchiveCatchUp] Mark not moved: ${errorMessage(error)}`);
  }
}

/**
 * Leave the marks of what just closed. A channel may open again before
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
    client.on(Events.GuildAvailable, () => void catchUp(client, mongo));
    client.on(Events.GuildUnavailable, () => void noteClosed(client, mongo));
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
