// ============================================================
// ChannelScan — read the history of one channel into the archive
// ============================================================
// Page by page from the newest message down, with a checkpoint after each
// page for the next run to go on from. Then the archived messages of the
// tracked users that the scan should have met are marked deleted.
// ============================================================

import type {
  FetchMessagesOptions,
  Message,
  Collection,
  TextChannel,
} from "discord.js";
import type {
  Collection as MongoCollection,
  Document,
  MongoClient,
} from "mongodb";
import { DISCORD_USERS } from "@rodrigo-barraza/utilities-library/taxonomy";
import { EXCLUDE_SOFT_DELETED } from "#root/constants.ts";
import { isAccessRefused } from "#root/services/discord/ArchivableChannels.ts";
import { markMissing } from "#root/services/discord/ArchiveWrites.ts";
import type { LiveWrites } from "#root/services/discord/ArchiveWrites.ts";
import { errorMessage } from "#root/services/discord/errors.ts";
import { saveHistoryPage } from "#root/services/discord/HistoryPages.ts";
import type { PageResult } from "#root/services/discord/HistoryPages.ts";

/**
 * Checkpoints of an earlier version are not trusted: that scraper called a
 * channel completed, and moved its cursor on, past pages it had lost.
 */
export const CHECKPOINT_VERSION = 2;

// After scraping each channel, remove messages from these users
// that exist in MongoDB but were deleted from Discord.
const CLEANUP_USER_IDS = [
  DISCORD_USERS.owner, // Rodrigo
  "1198099566088699904", // Lupos (bot)
];

/** Result of saving one page, with its date for the progress log */
type BulkSaveResult = PageResult & {
  _lastDate: string;
  /** Whether the save, or its checkpoint, broke: the scan reads no further. */
  brokeOff: boolean;
};

/** What the scans of one run over a server share, and count together. */
export interface ScrapeRun {
  guildId: string;
  mongo: MongoClient;
  collectionName: string;
  collection: MongoCollection<Document>;
  checkpointCollection: MongoCollection<Document>;
  batchSize: number;
  limitDate: Date | null;
  forceUpdate: boolean;
  autoResume: boolean;
  /** Channel id → the message its scan goes on from. */
  resumeMap: Map<string, string>;
  closedChannelIds: Set<string>;
  channelsProcessed: number;
  totalMessagesSaved: number;
  totalDuplicates: number;
  totalErrors: number;
  /** The part of totalErrors that another run could save. */
  retryableErrors: number;
}

/** Where the scan of a channel stands. */
interface ChannelScan {
  channel: TextChannel;
  live: LiveWrites;
  channelMessageCount: number;
  channelDuplicates: number;
  channelErrors: number;
  // Whether the scan lost anything on its way: a checkpoint never moves
  // past the loss, and the channel is not marked completed.
  lostMessages: boolean;
  /** Message IDs from the target users found on Discord */
  discordUserMessageIds: Set<string>;
  /** The oldest message read; the next page is the one before it. */
  lastId: string | null;
  // Bounds (unix ms) of the window actually scanned this run — used to
  // restrict the orphan-cleanup query below so messages outside the
  // scanned window are never falsely soft-deleted.
  newestScannedTimestamp: number | null;
  oldestScannedTimestamp: number | null;
  reachedHistoryStart: boolean;
  /** Pending write promise from previous iteration (pipelined) */
  pendingWrite: Promise<BulkSaveResult> | null;
}

/** What a page counts as that could not be read, or whose save broke. */
function lostPage(error: unknown): BulkSaveResult {
  const retryable = isAccessRefused(error) ? 0 : 1;
  return {
    saved: 0,
    duplicates: 0,
    errors: 1,
    retryable,
    _lastDate: "",
    brokeOff: true,
  };
}

function countBatch(
  run: ScrapeRun,
  scan: ChannelScan,
  result: BulkSaveResult,
): void {
  const { channel } = scan;
  scan.channelMessageCount += result.saved;
  scan.channelDuplicates += result.duplicates;
  scan.channelErrors += result.errors;
  run.totalMessagesSaved += result.saved;
  run.totalDuplicates += result.duplicates;
  run.totalErrors += result.errors;
  run.retryableErrors += result.retryable;
  scan.lostMessages ||= result.errors > 0;
  if (result.saved > 0) {
    console.log(
      `  [PROGRESS] #${channel.name}: +${result.saved} saved (${result.duplicates} skipped) | Date: ${result._lastDate}`,
    );
  } else if (result.duplicates > 0) {
    console.log(
      `  [SKIP] #${channel.name}: ${result.duplicates} messages already exist | Date: ${result._lastDate}`,
    );
  }
}

/** Note whom the page is by, and widen the scanned window over it. */
function notePage(
  scan: ChannelScan,
  messages: Collection<string, Message>,
): void {
  // Track message IDs from the target users
  for (const message of messages.values()) {
    if (CLEANUP_USER_IDS.includes(message.author?.id)) {
      scan.discordUserMessageIds.add(message.id);
    }
  }

  // Track the scanned window bounds (fetches are newest → oldest)
  const newestInBatch = messages.first();
  if (
    newestInBatch &&
    (scan.newestScannedTimestamp === null ||
      newestInBatch.createdTimestamp > scan.newestScannedTimestamp)
  ) {
    scan.newestScannedTimestamp = newestInBatch.createdTimestamp;
  }

  // Update pagination cursor immediately (sync — no waiting)
  const lastMessage = messages.last();
  if (lastMessage) {
    scan.lastId = lastMessage.id;
    if (
      scan.oldestScannedTimestamp === null ||
      lastMessage.createdTimestamp < scan.oldestScannedTimestamp
    ) {
      scan.oldestScannedTimestamp = lastMessage.createdTimestamp;
    }
  }
}

/** Persist how far the scan has come, for crash recovery. */
async function saveCheckpoint(
  run: ScrapeRun,
  { channel, lastId }: ChannelScan,
  batchDate: Date | undefined,
): Promise<void> {
  await run.checkpointCollection.updateOne(
    { guildId: run.guildId, channelId: channel.id },
    {
      $set: {
        version: CHECKPOINT_VERSION,
        completed: false,
        lastMessageId: lastId,
        lastMessageDate: batchDate,
        channelName: channel.name,
        updatedAt: new Date(),
      },
    },
    { upsert: true },
  );
}

/**
 * Save a page and its checkpoint. Never rejects, for nobody waits on it
 * while the next page is fetched: what broke is in the counts.
 */
async function writePage(
  run: ScrapeRun,
  scan: ChannelScan,
  messageBatch: Message[],
  batchDate: Date | undefined,
): Promise<BulkSaveResult> {
  const _lastDate = batchDate?.toISOString().split("T")[0] ?? "unknown";
  let result: PageResult = { saved: 0, duplicates: 0, errors: 0, retryable: 0 };
  try {
    result = await saveHistoryPage(messageBatch, {
      mongo: run.mongo,
      collectionName: run.collectionName,
      forceUpdate: run.forceUpdate,
      liveWrites: scan.live,
    });
    scan.lostMessages ||= result.errors > 0;
    if (run.autoResume && scan.lastId && !scan.lostMessages) {
      await saveCheckpoint(run, scan, batchDate);
    }
    return { ...result, _lastDate, brokeOff: false };
  } catch (writeError: unknown) {
    console.error(
      `  [ERROR] Batch write failed for #${scan.channel.name}: ${errorMessage(writeError)}`,
    );
    return {
      ...result,
      errors: result.errors + 1,
      retryable: result.retryable + 1,
      _lastDate,
      brokeOff: true,
    };
  }
}

/** Read the next page and start to write it. Returns whether more follow. */
async function readPage(run: ScrapeRun, scan: ChannelScan): Promise<boolean> {
  const { channel } = scan;
  const { batchSize, limitDate } = run;
  // Direct Discord.js fetch — simpler than the general-purpose wrapper
  const fetchOptions: FetchMessagesOptions = {
    limit: batchSize,
    cache: false,
  };
  if (scan.lastId) fetchOptions.before = scan.lastId;

  const messages = await channel.messages.fetch(fetchOptions);

  // Wait for previous batch's write to complete before accumulating stats
  let hasMoreMessages = true;
  if (scan.pendingWrite) {
    const result = await scan.pendingWrite;
    scan.pendingWrite = null;
    countBatch(run, scan, result);
    if (result.brokeOff) hasMoreMessages = false;
  }

  if (!messages || messages.size === 0) {
    scan.reachedHistoryStart = true;
    return false;
  }
  notePage(scan, messages);

  const lastMessageDate = messages.last()?.createdAt;

  // Check date limit
  if (limitDate && lastMessageDate && lastMessageDate < limitDate) {
    console.log(
      `  [DATE LIMIT] #${channel.name}: Reached date limit (${limitDate.toISOString().split("T")[0]}), stopping | Last message: ${lastMessageDate.toISOString()}`,
    );
    hasMoreMessages = false;
  }

  // End of channel history
  if (messages.size < batchSize) {
    hasMoreMessages = false;
    scan.reachedHistoryStart = true;
  }

  // Fire bulkWrite + checkpoint as a pipeline — next fetch starts immediately
  // The page that crosses the date limit is written only down to it.
  const messageBatch = Array.from(messages.values()).filter(
    (message) => !limitDate || message.createdAt >= limitDate,
  );
  scan.pendingWrite = writePage(run, scan, messageBatch, lastMessageDate);

  // discord.js handles rate limiting internally — no artificial delay needed
  return hasMoreMessages;
}

/** Read the channel down to its start or the date limit. */
async function readHistory(run: ScrapeRun, scan: ChannelScan): Promise<void> {
  const { channel } = scan;
  let hasMoreMessages = true;
  while (hasMoreMessages) {
    try {
      hasMoreMessages = await readPage(run, scan);
    } catch (fetchError: unknown) {
      console.error(
        `  [ERROR] Failed to fetch messages from #${channel.name}: ${errorMessage(fetchError)}`,
      );
      // A page is lost; a channel that refused it is closed to the bot.
      if (isAccessRefused(fetchError)) run.closedChannelIds.add(channel.id);
      countBatch(run, scan, lostPage(fetchError));
      hasMoreMessages = false;
    }
  }

  // Drain the final pipelined write
  if (scan.pendingWrite) countBatch(run, scan, await scan.pendingWrite);
}

/** The part of the scanned window whose messages must all have been met. */
function comparedRange(
  { limitDate }: ScrapeRun,
  { reachedHistoryStart }: ChannelScan,
  oldestScannedTimestamp: number,
  newestScannedTimestamp: number,
): Record<string, number> {
  const createdTimestampRange: Record<string, number> = {};
  if (!reachedHistoryStart) {
    createdTimestampRange.$gte = oldestScannedTimestamp;
  }
  // Nothing before the date limit was written, so nothing before it
  // is judged either.
  if (limitDate) {
    createdTimestampRange.$gte = Math.max(
      createdTimestampRange.$gte ?? 0,
      limitDate.getTime(),
    );
  }
  createdTimestampRange.$lte = newestScannedTimestamp;
  return createdTimestampRange;
}

/** Soft-delete the target users' messages in this range not on Discord. */
async function markOrphans(
  { collection, mongo }: ScrapeRun,
  { channel, discordUserMessageIds }: ChannelScan,
  createdTimestampRange: Record<string, number>,
): Promise<void> {
  const mongoUserMessages = await collection
    .find(
      {
        ...EXCLUDE_SOFT_DELETED,
        channelId: channel.id,
        "author.id": { $in: CLEANUP_USER_IDS },
        createdTimestamp: createdTimestampRange,
      },
      { projection: { id: 1 } },
    )
    .toArray();

  const orphanIds = mongoUserMessages
    .filter((document: Document) => !discordUserMessageIds.has(document.id))
    .map((document: Document) => document.id);

  if (orphanIds.length > 0) {
    const unmarked = await markMissing(mongo, orphanIds);
    if (unmarked > 0) throw new Error(`${unmarked} not marked yet`);
    console.log(
      `  [CLEANUP] #${channel.name}: Soft-deleted ${orphanIds.length} orphaned message(s) from tracked users`,
    );
  }
}

/**
 * Cleanup: soft-delete orphaned messages from target users.
 * Compare MongoDB messages by these users in this channel against
 * what was found on Discord — soft-delete any orphans. The comparison
 * must be limited to the window actually scanned this run: when a
 * dateLimit or resume checkpoint restricted the scan, messages outside
 * the window were never fetched and must not be treated as orphans.
 * Always bounded above: a message posted after the newest page was
 * fetched is in the archive but was never seen on this scan.
 */
async function cleanUpOrphans(
  run: ScrapeRun,
  scan: ChannelScan,
): Promise<void> {
  const { channel, newestScannedTimestamp, oldestScannedTimestamp } = scan;
  if (newestScannedTimestamp === null || oldestScannedTimestamp === null) {
    // The scanned window is empty or unknowable (e.g. checkpoint already
    // at history start, or the very first fetch failed) — orphans cannot
    // be detected safely, so skip cleanup for this channel.
    console.log(
      `  [CLEANUP] #${channel.name}: Skipped — no scanned window to compare against`,
    );
  } else if (scan.discordUserMessageIds.size > 0 || !run.limitDate) {
    try {
      await markOrphans(
        run,
        scan,
        comparedRange(
          run,
          scan,
          oldestScannedTimestamp,
          newestScannedTimestamp,
        ),
      );
    } catch (cleanupErr: unknown) {
      console.warn(
        `  [CLEANUP] #${channel.name}: cleanup failed: ${errorMessage(cleanupErr)}`,
      );
      countBatch(run, scan, lostPage(cleanupErr));
    }
  }
}

/**
 * Mark channel as completed so future runs skip it. Unmarked, the next run
 * reads it again: no reason to end the scans of the other channels.
 */
async function markCompleted(run: ScrapeRun, scan: ChannelScan): Promise<void> {
  const { channel } = scan;
  try {
    await run.checkpointCollection.updateOne(
      { guildId: run.guildId, channelId: channel.id },
      {
        $set: {
          version: CHECKPOINT_VERSION,
          completed: true,
          channelName: channel.name,
          updatedAt: new Date(),
        },
      },
      { upsert: true },
    );
  } catch (markError: unknown) {
    console.error(
      `  [ERROR] #${channel.name} not marked completed: ${errorMessage(markError)}`,
    );
    countBatch(run, scan, lostPage(markError));
  }
}

/** Scan one channel; what came of it is counted on `run`. */
export async function scanChannel(
  run: ScrapeRun,
  channel: TextChannel,
  live: LiveWrites,
): Promise<void> {
  const channelStartTime = Date.now();
  const scan: ChannelScan = {
    channel,
    live,
    channelMessageCount: 0,
    channelDuplicates: 0,
    channelErrors: 0,
    lostMessages: false,
    discordUserMessageIds: new Set(),
    // Use checkpoint (auto or explicit) if available
    lastId: run.resumeMap.get(channel.id) || null,
    newestScannedTimestamp: null,
    oldestScannedTimestamp: null,
    reachedHistoryStart: false,
    pendingWrite: null,
  };

  if (scan.lastId) {
    console.log(
      `[CHANNEL] Resuming: #${channel.name} (${channel.id}) from message ${scan.lastId}`,
    );
  } else {
    console.log(`[CHANNEL] Processing: #${channel.name} (${channel.id})`);
  }

  await readHistory(run, scan);
  await cleanUpOrphans(run, scan);
  if (run.autoResume && !scan.lostMessages) await markCompleted(run, scan);

  run.channelsProcessed++;
  const duration = ((Date.now() - channelStartTime) / 1000).toFixed(2);
  console.log(
    `  [COMPLETE] #${channel.name}: ${scan.channelMessageCount} saved, ${scan.channelDuplicates} duplicates, ${scan.channelErrors} errors (${duration}s)`,
  );
}
