// ============================================================
// HistoryScrape — read the channels of a server into the archive
// ============================================================
// Chooses the channels, and what each goes on from, and has them scanned
// (ChannelScan) several at a time.
// ============================================================

import type {
  Client,
  Collection,
  Guild,
  GuildTextBasedChannel,
  TextChannel,
} from "discord.js";
import type {
  Collection as MongoCollection,
  Document,
  MongoClient,
} from "mongodb";
import { MONGO_DB_NAME } from "#root/constants.ts";
import {
  archivableChannels,
  canReadHistory,
} from "#root/services/discord/ArchivableChannels.ts";
import { besideLiveWrites } from "#root/services/discord/ArchiveWrites.ts";
import {
  CHECKPOINT_VERSION,
  scanChannel,
} from "#root/services/discord/ChannelScan.ts";
import type { ScrapeRun } from "#root/services/discord/ChannelScan.ts";
import { ensureMessageIndexes } from "#root/services/discord/DatabaseIndexes.ts";
import { repairUniqueMessageIds } from "#root/services/discord/MessageIdIndex.ts";

/** Resume point for message scraping. */
interface ResumePoint {
  channelId: string;
  lastMessageId: string;
}

/** Options for fetchAndSaveAllServerMessages */
interface FetchAndSaveOptions {
  collectionName?: string;
  concurrencyLimit?: number;
  resumePoints?: ResumePoint[] | null;
  batchSize?: number;
  dateLimit?: string;
  categoryIds?: string[] | null;
  channelIds?: string[] | null;
  forceUpdate?: boolean;
  autoResume?: boolean;
  /**
   * For a catch-up: exactly these channels and threads, listed already. The
   * indexes stand since the start.
   */
  channels?: Collection<string, GuildTextBasedChannel> | null;
}

/** What earlier runs left to go on from. */
interface ResumeState {
  /** Channel id → the message its scan goes on from. */
  resumeMap: Map<string, string>;
  completedChannelIds: Set<string>;
}

type ChannelFilter = Pick<
  FetchAndSaveOptions,
  "channels" | "channelIds" | "categoryIds" | "resumePoints"
>;

/** The channels a scrape reads. */
interface ChosenChannels {
  textChannels: Collection<string, GuildTextBasedChannel>;
  /** Of the channels asked for by id, the ones this server has. */
  foundChannelIds: string[];
  /** Lists of threads that could not be read and may be missed. */
  unlisted: number;
}

async function loadResumeState(
  guildId: string,
  checkpointCollection: MongoCollection<Document>,
  {
    resumePoints,
    autoResume,
  }: Pick<Required<FetchAndSaveOptions>, "resumePoints" | "autoResume">,
): Promise<ResumeState> {
  const resumeMap = new Map<string, string>();
  const completedChannelIds = new Set<string>();

  if (resumePoints && Array.isArray(resumePoints)) {
    // Explicit resume points take priority
    resumePoints.forEach((point: ResumePoint) => {
      if (point.channelId && point.lastMessageId) {
        resumeMap.set(point.channelId, point.lastMessageId);
      }
    });
    console.log(`[RESUME] Using ${resumeMap.size} explicit checkpoint(s)`);
  } else if (autoResume) {
    // Load checkpoints from previous runs
    const checkpoints = await checkpointCollection
      .find({ guildId, version: CHECKPOINT_VERSION })
      .toArray();
    for (const cp of checkpoints) {
      if (cp.completed) {
        completedChannelIds.add(cp.channelId);
      } else if (cp.lastMessageId) {
        resumeMap.set(cp.channelId, cp.lastMessageId);
      }
    }
    if (completedChannelIds.size > 0) {
      console.log(
        `[AUTO-RESUME] Skipping ${completedChannelIds.size} already-completed channel(s)`,
      );
    }
    if (resumeMap.size > 0) {
      console.log(
        `[AUTO-RESUME] Resuming ${resumeMap.size} in-progress channel(s)`,
      );
    }
  }
  return { resumeMap, completedChannelIds };
}

async function chooseChannels(
  guild: Guild,
  limitDate: Date | null,
  { channels, channelIds, categoryIds, resumePoints }: ChannelFilter,
  { resumeMap, completedChannelIds }: ResumeState,
): Promise<ChosenChannels> {
  let unlisted = 0;
  let textChannels =
    channels ?? (await archivableChannels(guild, limitDate, () => unlisted++));

  let foundChannelIds: string[] = [];

  // Filter by specific channel IDs if provided (takes precedence)
  if (channelIds && Array.isArray(channelIds) && channelIds.length > 0) {
    textChannels = textChannels.filter((channel) =>
      channelIds.includes(channel.id),
    );
    foundChannelIds = [...textChannels.keys()];
    // Nothing is missing when all are there, whatever else was not listed.
    if (channelIds.every((id) => textChannels.has(id))) unlisted = 0;
    console.log(
      `[CHANNELS] Filtering to ${channelIds.length} specific channel(s) — ${textChannels.size} matched`,
    );
  }
  // Otherwise filter by category IDs if provided
  else if (
    categoryIds &&
    Array.isArray(categoryIds) &&
    categoryIds.length > 0
  ) {
    textChannels = textChannels.filter((channel) => {
      const categoryId = channel.isThread()
        ? channel.parent?.parentId
        : channel.parentId;
      return Boolean(categoryId && categoryIds.includes(categoryId));
    });
    console.log(
      `[CATEGORIES] Filtering to ${categoryIds.length} category/ies — ${textChannels.size} channel(s) matched`,
    );
  }

  // If explicit resumePoints provided, only process those channels
  if (resumePoints && resumeMap.size > 0) {
    textChannels = textChannels.filter((channel) => resumeMap.has(channel.id));
    console.log(
      `[CHANNELS] Will resume ${resumeMap.size} channel(s) from their last position`,
    );
  }

  // Skip channels completed in a previous run
  if (completedChannelIds.size > 0) {
    textChannels = textChannels.filter(
      (channel) => !completedChannelIds.has(channel.id),
    );
  }
  return { textChannels, foundChannelIds, unlisted };
}

function createConcurrencyLimiter(limit: number) {
  let activeCount = 0;
  const queue: (() => void)[] = [];

  const run = async <T>(fn: () => Promise<T>): Promise<T> => {
    while (activeCount >= limit) {
      await new Promise<void>((resolve) => queue.push(resolve));
    }
    activeCount++;
    try {
      return await fn();
    } finally {
      activeCount--;
      const resolve = queue.shift();
      if (resolve) resolve();
    }
  };

  return { run };
}

/** Scan the channels, `concurrencyLimit` of them at a time. */
async function scanChannels(
  run: ScrapeRun,
  openChannels: Collection<string, GuildTextBasedChannel>,
  concurrencyLimit: number,
): Promise<void> {
  const limiter = createConcurrencyLimiter(concurrencyLimit);
  const channelPromises: Promise<void>[] = [];
  for (const channel of openChannels.values()) {
    channelPromises.push(
      limiter.run(() =>
        besideLiveWrites((live) =>
          scanChannel(run, channel as TextChannel, live),
        ),
      ),
    );
  }
  await Promise.all(channelPromises);
}

function logFinished(
  run: ScrapeRun,
  guildName: string,
  totalDuration: string,
): void {
  console.log(`\n[FINISHED] Message fetch complete for guild: ${guildName}`);
  console.log(`  - Channels processed: ${run.channelsProcessed}`);
  console.log(`  - Messages saved: ${run.totalMessagesSaved}`);
  console.log(`  - Duplicates skipped: ${run.totalDuplicates}`);
  console.log(`  - Errors: ${run.totalErrors}`);
  console.log(`  - Duration: ${totalDuration}s`);
}

/**
 * Fetches and saves all messages from a Discord server to MongoDB.
 * Supports category filtering, date limits, auto-resume via checkpoints,
 * and concurrent channel processing with bulk upserts.
 */
export async function fetchAndSaveAllServerMessages(
  client: Client,
  mongo: MongoClient,
  guildId: string,
  options: FetchAndSaveOptions = {},
) {
  const {
    collectionName = "Messages",
    concurrencyLimit = 10,
    resumePoints = null,
    batchSize = 100,
    dateLimit = "2025-11-01",
    forceUpdate = false,
    autoResume = true,
  } = options;

  const startTime = Date.now();
  const limitDate = dateLimit ? new Date(dateLimit) : null;

  console.log(`[START] Beginning message fetch for guild: ${guildId}`);
  if (limitDate) {
    console.log(
      `[CONFIG] Date limit: ${limitDate.toISOString().split("T")[0]}`,
    );
  }

  // Get the guild
  const guild = client.guilds.cache.get(guildId);
  if (!guild) {
    console.error(`[ERROR] Guild with ID ${guildId} not found`);
    return;
  }
  console.log(`[GUILD] Found guild: ${guild.name}`);

  const db = mongo.db(MONGO_DB_NAME);
  const collection = db.collection(collectionName);
  const checkpointCollection = db.collection("MessageScrapeCheckpoints");

  if (!options.channels) {
    await repairUniqueMessageIds(mongo, collectionName);
    await ensureMessageIndexes(collection, collectionName);
  }

  const resumeState = await loadResumeState(guildId, checkpointCollection, {
    resumePoints,
    autoResume,
  });
  const { textChannels, foundChannelIds, unlisted } = await chooseChannels(
    guild,
    limitDate,
    options,
    resumeState,
  );
  const openChannels = textChannels.filter(canReadHistory);
  const closedChannelIds = new Set(
    textChannels.keys().filter((id) => !openChannels.has(id)),
  );
  console.log(
    `[CHANNELS] ${openChannels.size} channel(s) and thread(s) to process, ${closedChannelIds.size} closed to the bot`,
  );

  const run: ScrapeRun = {
    guildId,
    mongo,
    collectionName,
    collection,
    checkpointCollection,
    batchSize,
    limitDate,
    forceUpdate,
    autoResume,
    resumeMap: resumeState.resumeMap,
    closedChannelIds,
    channelsProcessed: 0,
    totalMessagesSaved: 0,
    totalDuplicates: 0,
    totalErrors: unlisted,
    retryableErrors: unlisted,
  };
  await scanChannels(run, openChannels, concurrencyLimit);

  const totalDuration = ((Date.now() - startTime) / 1000).toFixed(2);
  logFinished(run, guild.name, totalDuration);

  return {
    guildId,
    guildName: guild.name,
    channelsProcessed: run.channelsProcessed,
    closedChannelIds: [...closedChannelIds],
    foundChannelIds,
    totalMessagesSaved: run.totalMessagesSaved,
    totalDuplicates: run.totalDuplicates,
    totalErrors: run.totalErrors,
    retryableErrors: run.retryableErrors,
    totalDuration: parseFloat(totalDuration),
  };
}
