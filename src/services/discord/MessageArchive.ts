// ============================================================
// MessageArchive — Bulk scraping/archival + Mongo persistence
// ============================================================
// fetchAndSaveAllServerMessages, purgeDeletedMessagesForUsers,
// backfillMediaArchive, deleteDuplicateMessagesByID,
// saveMessageToMongo, updateMessageInMongo, syncReactionsToMongo
// moved verbatim from DiscordUtilityService.ts (R1 split).
// DiscordUtilityService keeps delegating facade methods, so all
// existing callers continue to work unchanged.
// ============================================================

import {
  ChannelType,
  Collection,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
} from "discord.js";
import type {
  AnyThreadChannel,
  Client,
  Guild,
  GuildBasedChannel,
  GuildTextBasedChannel,
  Message,
  MessageReaction,
  PartialMessage,
  TextChannel,
} from "discord.js";
import type { Collection as MongoCollection, Document } from "mongodb";
import { MONGO_DB_NAME, EXCLUDE_SOFT_DELETED } from "#root/constants.ts";
import MediaArchivalService from "#root/services/MediaArchivalService.ts";
import {
  archiveDocument,
  archiveUpdate,
} from "#root/services/discord/ArchiveDocument.ts";
import {
  transformMessageRoot,
  transformReaction,
} from "#root/services/discord/transformers.ts";
import {
  besideLiveWrites,
  inMessageOrder,
  noteLiveReactions,
  noteLiveSave,
  remarkDeleted,
  writeOrKeep,
} from "#root/services/discord/ArchiveWrites.ts";
import type { LiveWrites } from "#root/services/discord/ArchiveWrites.ts";
import { ensureMessageIndexes } from "#root/services/discord/DatabaseIndexes.ts";
import { errorMessage } from "#root/services/discord/errors.ts";
import { saveHistoryPage } from "#root/services/discord/HistoryPages.ts";
import type { PageResult } from "#root/services/discord/HistoryPages.ts";
import {
  deleteDuplicateMessagesByID,
  ensureUniqueMessageIds,
} from "#root/services/discord/MessageIdIndex.ts";
import { DISCORD_USERS } from "@rodrigo-barraza/utilities-library/taxonomy";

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

/** Options for purgeDeletedMessagesForUsers */
interface PurgeOptions {
  collectionName?: string;
  concurrencyLimit?: number;
}

/** Options for backfillMediaArchive */
interface BackfillOptions {
  collectionName?: string;
  authorIds?: string[] | null;
  guildId?: string | null;
  channelId?: string | null;
  forceRetry?: boolean;
  batchSize?: number;
}

/** Options for fetchMessages */
export interface FetchMessagesOptions {
  limit?: number;
  before?: string;
  after?: string;
  around?: string;
  cache?: boolean;
}

/** Result of saving one page, with its date for the progress log */
type BulkSaveResult = PageResult & { _lastDate: string };

/**
 * Checkpoints of an earlier version are not trusted: that scraper called a
 * channel completed, and moved its cursor on, past pages it had lost.
 */
const CHECKPOINT_VERSION = 2;

/** Result of channel processing */
interface ChannelProcessResult {
  saved: number;
  duplicates: number;
  errors: number;
}

/** Parents whose threads hold messages: text, announcement, forum, media. */
const THREAD_PARENT_TYPES = new Set([
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.GuildForum,
  ChannelType.GuildMedia,
]);

/** Whether Discord refused access; asking again gets the same answer. */
function isAccessRefused(error: unknown): boolean {
  return (error as { status?: number } | null)?.status === 403;
}

/** What a page counts as that could not be read, or whose save broke. */
function lostPage(error: unknown): BulkSaveResult {
  const retryable = isAccessRefused(error) ? 0 : 1;
  return { saved: 0, duplicates: 0, errors: 1, retryable, _lastDate: "" };
}

const loggedUnreadable = new Set<string>();

/**
 * Whether the bot may read what was said here. Without the permission
 * Discord answers with an empty history, not with an error, so it has to be
 * checked first. A channel closed to the bot is named once in the log.
 */
function canReadHistory(channel: GuildTextBasedChannel): boolean {
  const needed = [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.ReadMessageHistory,
  ];
  if (channel.isVoiceBased()) needed.push(PermissionFlagsBits.Connect);
  // Null when the bot or a thread's parent is not cached: the read will tell.
  const permissions = channel.permissionsFor(channel.client.user);
  const readable = permissions?.has(needed) ?? true;
  if (readable) {
    loggedUnreadable.delete(channel.id);
  } else if (!loggedUnreadable.has(channel.id)) {
    loggedUnreadable.add(channel.id);
    console.warn(
      `[CHANNELS] #${channel.name} (${channel.id}) is closed to the bot: its history is not archived`,
    );
  }
  return readable;
}

/**
 * Every guild channel whose messages the live archive keeps: text-based
 * channels (text, announcement, voice and stage chat) and threads, active
 * and archived. Archived threads are walked newest first and stop at
 * `since`, since a thread archived before it has no message after it.
 * `onUnlisted` hears of a list that could not be read but may be later.
 */
export async function archivableChannels(
  guild: Guild,
  since: Date | null,
  onUnlisted: () => void = () => {},
): Promise<Collection<string, GuildTextBasedChannel>> {
  const channels = new Collection<string, GuildTextBasedChannel>();
  for (const channel of guild.channels.cache.values()) {
    // Threads the cache holds count even when the active fetch below fails.
    if (channel.isTextBased()) channels.set(channel.id, channel);
  }
  try {
    const active = await guild.channels.fetchActiveThreads();
    for (const thread of active.threads.values()) {
      channels.set(thread.id, thread);
    }
  } catch (error: unknown) {
    console.warn(
      `[CHANNELS] Active threads of ${guild.name} not listed: ${errorMessage(error)}`,
    );
    if (!isAccessRefused(error)) onUnlisted();
  }
  for (const parent of guild.channels.cache.values()) {
    if (!THREAD_PARENT_TYPES.has(parent.type) || !("threads" in parent)) {
      continue;
    }
    for (const thread of await archivedThreads(parent, since, onUnlisted)) {
      channels.set(thread.id, thread);
    }
  }
  return channels;
}

/**
 * A parent's archived threads archived at or after `since`. Public threads,
 * and private ones listed whole (fetchAll, which needs Manage Threads), come
 * newest archive first, so the walk stops at `since`. Without Manage
 * Threads only the joined private threads are listed, ordered by thread id,
 * so every page is read and each thread filtered alone. Forum and media
 * channels hold no private threads.
 */
async function archivedThreads(
  parent: Extract<GuildBasedChannel, { threads: unknown }>,
  since: Date | null,
  onUnlisted: () => void,
): Promise<AnyThreadChannel[]> {
  const isRecent = (thread: AnyThreadChannel) =>
    !since || (thread.archiveTimestamp ?? Date.now()) >= since.getTime();
  const listings: { type: "public" | "private"; fetchAll: boolean }[] = [
    { type: "public", fetchAll: false },
  ];
  if (
    parent.type === ChannelType.GuildText ||
    parent.type === ChannelType.GuildAnnouncement
  ) {
    listings.push({ type: "private", fetchAll: true });
  }
  const found: AnyThreadChannel[] = [];
  for (let index = 0; index < listings.length; index++) {
    const { type, fetchAll } = listings[index];
    const byArchiveTime = type === "public" || fetchAll;
    let before: AnyThreadChannel | undefined;
    try {
      for (;;) {
        const page = await parent.threads.fetchArchived({
          type,
          fetchAll,
          before,
          limit: 100,
        });
        const threads = [...page.threads.values()] as AnyThreadChannel[];
        found.push(...threads.filter(isRecent));
        const reachedSince =
          byArchiveTime && threads.some((thread) => !isRecent(thread));
        const last = threads.at(-1);
        if (!page.hasMore || reachedSince || !last || last.id === before?.id) {
          break;
        }
        before = last;
      }
    } catch (error: unknown) {
      if (!isAccessRefused(error)) onUnlisted();
      if (type === "private" && fetchAll) {
        // Without Manage Threads only joined private threads can be listed.
        console.warn(
          `[CHANNELS] Private threads of #${parent.name} not listed whole (${errorMessage(error)}): listing joined ones`,
        );
        listings.push({ type: "private", fetchAll: false });
        continue;
      }
      console.warn(
        `[CHANNELS] Archived ${type} threads of #${parent.name} not listed: ${errorMessage(error)}`,
      );
    }
  }
  return found;
}

/** Write one live message, in order with the other writes about it. */
async function writeLiveMessage(
  message: Message,
  mongo: import("mongodb").MongoClient,
  collectionName: string,
  options: { replaceAll?: boolean } = {},
): Promise<void> {
  await inMessageOrder([message.id], async () => {
    const document = await archiveDocument(message);
    const update = archiveUpdate(message, document, options);
    await writeOrKeep(`Message ${message.id}`, async () => {
      await mongo
        .db(MONGO_DB_NAME)
        .collection(collectionName)
        .updateOne({ id: document.id }, update, { upsert: true });
      await remarkDeleted(mongo, [message.id]);
    });
    noteLiveSave(message.id);
  });
}

/**
 * Copy the media of an archived message and link the copies. Returns
 * whether it had any. Runs in message order, so that an edit made during
 * the copying is written after it.
 */
async function backfillMessageMedia(
  channel: TextChannel,
  document: Document,
  collection: MongoCollection<Document>,
): Promise<boolean> {
  const store = (fields: Document) =>
    collection.updateOne({ _id: document._id }, { $set: fields });
  let message: Message;
  try {
    // The live message has fresh CDN URLs.
    message = await channel.messages.fetch(document.id as string);
  } catch (error: unknown) {
    if (
      (error as { code?: number }).code !== RESTJSONErrorCodes.UnknownMessage
    ) {
      throw error;
    }
    console.log(
      `  [BACKFILL] Message ${document.id} deleted from Discord — marking empty`,
    );
    await store({ mediaArchive: {} });
    return false;
  }

  const mediaArchive = await MediaArchivalService.archiveMessageMedia(message);
  if (Object.keys(mediaArchive).length === 0) {
    await store({ mediaArchive: {} });
    return false;
  }
  const fresh = transformMessageRoot(message);
  MediaArchivalService.rewriteDocumentUrls(fresh, mediaArchive);
  await store({
    mediaArchive,
    attachments: fresh.attachments,
    stickers: fresh.stickers,
    embeds: fresh.embeds,
    messageSnapshots: fresh.messageSnapshots,
  });
  return true;
}

const MessageArchive = {
  // Fetches and saves all messages from a Discord server to MongoDB.
  // Supports category filtering, date limits, auto-resume via checkpoints,
  // and concurrent channel processing with bulk upserts.
  async fetchAndSaveAllServerMessages(
    client: Client,
    mongo: import("mongodb").MongoClient,
    guildId: string,
    options: FetchAndSaveOptions = {},
  ) {
    const {
      collectionName = "Messages",
      concurrencyLimit = 10,
      resumePoints = null,
      batchSize = 100,
      dateLimit = "2025-11-01",
      categoryIds = null,
      channelIds = null,
      forceUpdate = false,
      autoResume = true,
      channels = null,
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

    // ── Database setup ──────────────────────────────────────────────
    const db = mongo.db(MONGO_DB_NAME);
    const collection = db.collection(collectionName);
    const checkpointCollection = db.collection("MessageScrapeCheckpoints");

    if (!channels) {
      await ensureUniqueMessageIds(mongo, collectionName);
      await ensureMessageIndexes(collection, collectionName);
    }

    // ── Resume logic ────────────────────────────────────────────────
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

    // ── Channel filtering ───────────────────────────────────────────
    let unlisted = 0;
    let textChannels =
      channels ??
      (await archivableChannels(guild, limitDate, () => unlisted++));

    // Filter by specific channel IDs if provided (takes precedence)
    if (channelIds && Array.isArray(channelIds) && channelIds.length > 0) {
      textChannels = textChannels.filter((channel) =>
        channelIds.includes(channel.id),
      );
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
      textChannels = textChannels.filter((channel) =>
        resumeMap.has(channel.id),
      );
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

    const openChannels = textChannels.filter(canReadHistory);
    const channelsClosed = textChannels.size - openChannels.size;

    console.log(
      `[CHANNELS] ${openChannels.size} channel(s) and thread(s) to process, ${channelsClosed} closed to the bot`,
    );

    // ── Statistics ──────────────────────────────────────────────────
    let totalMessagesSaved = 0;
    let totalDuplicates = 0;
    let totalErrors = unlisted;
    // The part of totalErrors that another run could save.
    let retryableErrors = unlisted;
    let channelsProcessed = 0;

    // ── Concurrency limiter ─────────────────────────────────────────
    const createConcurrencyLimiter = (limit: number) => {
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
    };

    const limiter = createConcurrencyLimiter(concurrencyLimit); // ── User IDs for deleted message cleanup ────────────────────────
    // After scraping each channel, remove messages from these users
    // that exist in MongoDB but were deleted from Discord.
    const CLEANUP_USER_IDS = [
      DISCORD_USERS.owner, // Rodrigo
      "1198099566088699904", // Lupos (bot)
    ];

    // ── Process a single channel ────────────────────────────────────
    const processChannel = async (channel: TextChannel, live: LiveWrites) => {
      const channelStartTime = Date.now();
      let channelMessageCount = 0;
      let channelDuplicates = 0;
      let channelErrors = 0;
      // Whether the scan lost anything on its way: a checkpoint never moves
      // past the loss, and the channel is not marked completed.
      let lostMessages = false;

      const countBatch = (result: BulkSaveResult) => {
        channelMessageCount += result.saved;
        channelDuplicates += result.duplicates;
        channelErrors += result.errors;
        totalMessagesSaved += result.saved;
        totalDuplicates += result.duplicates;
        totalErrors += result.errors;
        retryableErrors += result.retryable;
        lostMessages ||= result.errors > 0;
        if (result.saved > 0) {
          console.log(
            `  [PROGRESS] #${channel.name}: +${result.saved} saved (${result.duplicates} skipped) | Date: ${result._lastDate}`,
          );
        } else if (result.duplicates > 0) {
          console.log(
            `  [SKIP] #${channel.name}: ${result.duplicates} messages already exist | Date: ${result._lastDate}`,
          );
        }
      };

      // Track message IDs from the target users found on Discord
      const discordUserMessageIds = new Set<string>();

      // Use checkpoint (auto or explicit) if available
      let lastId = resumeMap.get(channel.id) || null;

      // Bounds (unix ms) of the window actually scanned this run — used to
      // restrict the orphan-cleanup query below so messages outside the
      // scanned window are never falsely soft-deleted.
      let newestScannedTimestamp: number | null = null;
      let oldestScannedTimestamp: number | null = null;
      let reachedHistoryStart = false;

      if (lastId) {
        console.log(
          `[CHANNEL] Resuming: #${channel.name} (${channel.id}) from message ${lastId}`,
        );
      } else {
        console.log(`[CHANNEL] Processing: #${channel.name} (${channel.id})`);
      }

      let hasMoreMessages = true;
      let lastMessageDate = null;

      // Pending write promise from previous iteration (pipelined)
      let pendingWrite = null;

      while (hasMoreMessages) {
        try {
          // Direct Discord.js fetch — simpler than the general-purpose wrapper
          const fetchOptions: FetchMessagesOptions = {
            limit: batchSize,
            cache: false,
          };
          if (lastId) fetchOptions.before = lastId;

          const messages = await channel.messages.fetch(fetchOptions);

          // Wait for previous batch's write to complete before accumulating stats
          if (pendingWrite) {
            countBatch(await pendingWrite);
            pendingWrite = null;
          }

          if (!messages || messages.size === 0) {
            hasMoreMessages = false;
            reachedHistoryStart = true;
            break;
          }

          // Track message IDs from the target users
          for (const message of messages.values()) {
            if (CLEANUP_USER_IDS.includes(message.author?.id)) {
              discordUserMessageIds.add(message.id);
            }
          }

          // Track the scanned window bounds (fetches are newest → oldest)
          const newestInBatch = messages.first();
          if (
            newestInBatch &&
            (newestScannedTimestamp === null ||
              newestInBatch.createdTimestamp > newestScannedTimestamp)
          ) {
            newestScannedTimestamp = newestInBatch.createdTimestamp;
          }

          // Update pagination cursor immediately (sync — no waiting)
          const lastMessage = messages.last();
          if (lastMessage) {
            lastId = lastMessage.id;
            lastMessageDate = lastMessage.createdAt;
            if (
              oldestScannedTimestamp === null ||
              lastMessage.createdTimestamp < oldestScannedTimestamp
            ) {
              oldestScannedTimestamp = lastMessage.createdTimestamp;
            }
          }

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
            reachedHistoryStart = true;
          }

          // Fire bulkWrite + checkpoint as a pipeline — next fetch starts immediately
          // The page that crosses the date limit is written only down to it.
          const messageBatch = Array.from(messages.values()).filter(
            (message) => !limitDate || message.createdAt >= limitDate,
          );
          const batchDate = lastMessageDate;
          pendingWrite = (async (): Promise<BulkSaveResult> => {
            const result = await saveHistoryPage(messageBatch, {
              mongo,
              collectionName,
              forceUpdate,
              liveWrites: live,
            });
            lostMessages ||= result.errors > 0;

            // Persist checkpoint for crash recovery
            if (autoResume && lastId && !lostMessages) {
              await checkpointCollection.updateOne(
                { guildId, channelId: channel.id },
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

            const _lastDate = batchDate?.toISOString().split("T")[0];
            return { ...result, _lastDate: _lastDate ?? "unknown" };
          })();

          // discord.js handles rate limiting internally — no artificial delay needed
        } catch (fetchError: unknown) {
          console.error(
            `  [ERROR] Failed to fetch messages from #${channel.name}: ${errorMessage(fetchError)}`,
          );
          countBatch(lostPage(fetchError));
          hasMoreMessages = false;
        }
      }

      // Drain the final pipelined write
      if (pendingWrite) {
        try {
          countBatch(await pendingWrite);
        } catch (writeError: unknown) {
          console.error(
            `  [ERROR] Final batch write failed for #${channel.name}: ${errorMessage(writeError)}`,
          );
          countBatch(lostPage(writeError));
        }
      }

      // ── Cleanup: soft-delete orphaned messages from target users ──
      // Compare MongoDB messages by these users in this channel against
      // what was found on Discord — soft-delete any orphans. The comparison
      // must be limited to the window actually scanned this run: when a
      // dateLimit or resume checkpoint restricted the scan, messages outside
      // the window were never fetched and must not be treated as orphans.
      const needsLowerBound = !reachedHistoryStart;
      // Always bounded above: a message posted after the newest page was
      // fetched is in the archive but was never seen on this scan.
      const needsUpperBound = true;
      const scannedNothing =
        newestScannedTimestamp === null || oldestScannedTimestamp === null;
      if ((needsLowerBound || needsUpperBound) && scannedNothing) {
        // The scanned window is empty or unknowable (e.g. checkpoint already
        // at history start, or the very first fetch failed) — orphans cannot
        // be detected safely, so skip cleanup for this channel.
        console.log(
          `  [CLEANUP] #${channel.name}: Skipped — no scanned window to compare against`,
        );
      } else if (discordUserMessageIds.size > 0 || !limitDate) {
        try {
          const createdTimestampRange: Record<string, number> = {};
          if (needsLowerBound && oldestScannedTimestamp !== null) {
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
          if (needsUpperBound && newestScannedTimestamp !== null) {
            createdTimestampRange.$lte = newestScannedTimestamp;
          }

          const mongoUserMessages = await collection
            .find(
              {
                ...EXCLUDE_SOFT_DELETED,
                channelId: channel.id,
                "author.id": { $in: CLEANUP_USER_IDS },
                ...(Object.keys(createdTimestampRange).length > 0
                  ? { createdTimestamp: createdTimestampRange }
                  : {}),
              },
              { projection: { id: 1 } },
            )
            .toArray();

          const orphanIds = mongoUserMessages
            .filter(
              (document: import("mongodb").Document) =>
                !discordUserMessageIds.has(document.id),
            )
            .map((document: import("mongodb").Document) => document.id);

          if (orphanIds.length > 0) {
            const softDeleteResult = await collection.updateMany(
              { id: { $in: orphanIds } },
              { $set: { isDeleted: true, deletedAt: new Date() } },
            );
            console.log(
              `  [CLEANUP] #${channel.name}: Soft-deleted ${softDeleteResult.modifiedCount} orphaned message(s) from tracked users`,
            );
          }
        } catch (cleanupErr: unknown) {
          console.warn(
            `  [CLEANUP] #${channel.name}: cleanup failed: ${errorMessage(cleanupErr)}`,
          );
        }
      }

      // Mark channel as completed so future runs skip it
      if (autoResume && !lostMessages) {
        await checkpointCollection.updateOne(
          { guildId, channelId: channel.id },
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
      }

      channelsProcessed++;
      const duration = ((Date.now() - channelStartTime) / 1000).toFixed(2);
      console.log(
        `  [COMPLETE] #${channel.name}: ${channelMessageCount} saved, ${channelDuplicates} duplicates, ${channelErrors} errors (${duration}s)`,
      );

      return {
        saved: channelMessageCount,
        duplicates: channelDuplicates,
        errors: channelErrors,
      };
    };

    // ── Dispatch all channels ───────────────────────────────────────
    const channelPromises: Promise<ChannelProcessResult | undefined>[] = [];
    for (const channel of openChannels.values()) {
      channelPromises.push(
        limiter.run(() =>
          besideLiveWrites((live) =>
            processChannel(channel as TextChannel, live),
          ),
        ),
      );
    }

    await Promise.all(channelPromises);

    const totalDuration = ((Date.now() - startTime) / 1000).toFixed(2);

    console.log(`\n[FINISHED] Message fetch complete for guild: ${guild.name}`);
    console.log(`  - Channels processed: ${channelsProcessed}`);
    console.log(`  - Messages saved: ${totalMessagesSaved}`);
    console.log(`  - Duplicates skipped: ${totalDuplicates}`);
    console.log(`  - Errors: ${totalErrors}`);
    console.log(`  - Duration: ${totalDuration}s`);

    return {
      guildId,
      guildName: guild.name,
      channelsProcessed,
      channelsClosed,
      totalMessagesSaved,
      totalDuplicates,
      totalErrors,
      retryableErrors,
      totalDuration: parseFloat(totalDuration),
    };
  },

  /**
   * Soft-delete orphaned messages for specific users.
   * Queries MongoDB for all messages by the given user IDs, then verifies
   * each one against Discord. Messages that no longer exist (404/10008)
   * are soft-deleted in MongoDB (isDeleted + deletedAt).
   */
  async purgeDeletedMessagesForUsers(
    client: Client,
    mongo: import("mongodb").MongoClient,
    guildId: string,
    userIds: string[],
    options: PurgeOptions = {},
  ) {
    const { collectionName = "Messages", concurrencyLimit = 5 } = options;

    const startTime = Date.now();
    const db = mongo.db(MONGO_DB_NAME);
    const collection = db.collection(collectionName as string);
    const guild = client.guilds.cache.get(guildId);

    if (!guild) {
      console.error(`[CLEANUP] Guild ${guildId} not found`);
      return { verified: 0, deleted: 0, errors: 0 };
    }

    // Find all messages in MongoDB by these users in this guild
    const mongoMessages = await collection
      .find(
        { ...EXCLUDE_SOFT_DELETED, guildId, "author.id": { $in: userIds } },
        { projection: { id: 1, channelId: 1, "author.id": 1 } },
      )
      .toArray();

    console.log(
      `[CLEANUP] Found ${mongoMessages.length} message(s) from ${userIds.length} tracked user(s) to verify`,
    );
    if (mongoMessages.length === 0)
      return { verified: 0, deleted: 0, errors: 0 };

    // Group by channel for efficient processing
    const byChannel = new Map<string, string[]>();
    for (const document of mongoMessages) {
      const chId = document.channelId as string;
      if (!byChannel.has(chId)) {
        byChannel.set(chId, []);
      }
      byChannel.get(chId)!.push(document.id as string);
    }

    let totalVerified = 0;
    let totalDeleted = 0;
    let totalErrors = 0;

    for (const [channelId, messageIds] of byChannel) {
      const channel = guild.channels.cache.get(channelId);
      if (!channel) {
        console.warn(
          `  [CLEANUP] Channel ${channelId} not in cache — skipping ${messageIds.length} message(s)`,
        );
        totalErrors += messageIds.length;
        continue;
      }

      const orphanIds: string[] = [];

      // Process in concurrency-limited chunks
      for (let i = 0; i < messageIds.length; i += concurrencyLimit) {
        const chunk = messageIds.slice(i, i + concurrencyLimit);
        const results = await Promise.allSettled(
          chunk.map(async (msgId: string) => {
            try {
              await (channel as TextChannel).messages.fetch(msgId);
              return { exists: true, id: msgId };
            } catch (error: unknown) {
              const discordError = error as Error & { code?: number };
              if (discordError.code === 10008) {
                return { exists: false, id: msgId };
              }
              // Other errors (permissions, rate limit) — don't assume deleted
              throw error;
            }
          }),
        );

        for (const result of results) {
          if (result.status === "fulfilled") {
            if (result.value.exists) {
              totalVerified++;
            } else {
              orphanIds.push(result.value.id);
            }
          } else {
            totalErrors++;
            console.warn(
              `  [CLEANUP] Error checking message in #${channel.name}: ${result.reason?.message}`,
            );
          }
        }
      }

      if (orphanIds.length > 0) {
        const softDeleteResult = await collection.updateMany(
          { id: { $in: orphanIds } },
          { $set: { isDeleted: true, deletedAt: new Date() } },
        );
        totalDeleted += softDeleteResult.modifiedCount;
        console.log(
          `  [CLEANUP] #${channel.name}: Soft-deleted ${softDeleteResult.modifiedCount} message(s)`,
        );
      } else {
        console.log(
          `  [CLEANUP] #${channel.name}: All ${messageIds.length} message(s) still exist`,
        );
      }
    }

    const duration = ((Date.now() - startTime) / 1000).toFixed(2);
    console.log(
      `[CLEANUP] Complete — verified: ${totalVerified}, deleted: ${totalDeleted}, errors: ${totalErrors} (${duration}s)`,
    );

    return {
      verified: totalVerified,
      deleted: totalDeleted,
      errors: totalErrors,
    };
  },

  /**
   * Backfill media archive for messages that still have Discord CDN URLs.
   * Finds messages missing `mediaArchive` that have attachments, downloads
   * the media to MinIO, and updates the document with permanent URLs.
   */
  async backfillMediaArchive(
    client: Client,
    mongo: import("mongodb").MongoClient,
    options: BackfillOptions = {},
  ) {
    const {
      collectionName = "Messages",
      authorIds = null,
      guildId = null,
      channelId = null,
      forceRetry = false,
      batchSize = 50,
    } = options;

    if (!MediaArchivalService.isAvailable()) {
      console.error("[BACKFILL] MinIO not available — cannot backfill media");
      return { processed: 0, archived: 0, errors: 0 };
    }

    const startTime = Date.now();
    const db = mongo.db(MONGO_DB_NAME);
    const collection = db.collection(collectionName as string);

    // Build query: messages with media but no/empty mediaArchive
    const archiveConditions: import("mongodb").Filter<
      import("mongodb").Document
    >[] = [{ mediaArchive: { $exists: false } }];
    // forceRetry: also re-process messages that were previously marked
    // with empty mediaArchive (e.g. URLs were expired during prior attempts)
    if (forceRetry) {
      archiveConditions.push({ mediaArchive: { $eq: {} } });
    }

    const query: import("mongodb").Filter<import("mongodb").Document> = {
      ...EXCLUDE_SOFT_DELETED,
      $and: [
        { $or: archiveConditions },
        {
          $or: [
            { "attachments.0": { $exists: true } },
            { "stickers.0": { $exists: true } },
            { "embeds.0": { $exists: true } },
            { "messageSnapshots.attachments.0": { $exists: true } },
            { "messageSnapshots.stickers.0": { $exists: true } },
            { "messageSnapshots.embeds.0": { $exists: true } },
          ],
        },
      ],
    };
    if (authorIds) query["author.id"] = { $in: authorIds };
    if (guildId) query.guildId = guildId;
    if (channelId) query.channelId = channelId;

    const totalCount = await collection.countDocuments(query);
    console.log(
      `[BACKFILL] Found ${totalCount} message(s) needing media archival`,
    );
    if (totalCount === 0) return { processed: 0, archived: 0, errors: 0 };

    // Load all docs, group by channel
    const docs = await collection.find(query).batchSize(batchSize).toArray();
    const byChannel = new Map<string, import("mongodb").Document[]>();
    for (const document of docs) {
      const chId = document.channelId as string;
      if (!byChannel.has(chId)) {
        byChannel.set(chId, []);
      }
      byChannel.get(chId)!.push(document);
    }

    const guild = guildId ? client.guilds.cache.get(guildId as string) : null;
    let processed = 0;
    let archived = 0;
    let errors = 0;

    for (const [channelId, channelDocs] of byChannel) {
      // Resolve channel from guild cache or client channels
      const channel = guild
        ? guild.channels.cache.get(channelId)
        : client.channels.cache.get(channelId);

      if (!channel) {
        console.warn(
          `  [BACKFILL] Channel ${channelId} not in cache — skipping ${channelDocs.length} message(s)`,
        );
        // Mark as empty mediaArchive so we don't retry endlessly
        for (const document of channelDocs) {
          await collection.updateOne(
            { _id: document._id },
            { $set: { mediaArchive: {} } },
          );
          processed++;
        }
        continue;
      }

      for (const document of channelDocs) {
        processed++;

        try {
          const hadMedia = await inMessageOrder([document.id], () =>
            backfillMessageMedia(channel as TextChannel, document, collection),
          );
          if (hadMedia) archived++;

          if (processed % 25 === 0) {
            console.log(
              `  [BACKFILL] Progress: ${processed}/${totalCount} processed, ${archived} archived`,
            );
          }
        } catch (error: unknown) {
          errors++;
          console.error(
            `  [BACKFILL] Error processing message ${document.id}: ${errorMessage(error)}`,
          );
          // Mark failed so we don't retry on next run (can be cleared manually)
          await collection.updateOne(
            { _id: document._id },
            { $set: { mediaArchive: {} } },
          );
        }
      }
    }

    const duration = ((Date.now() - startTime) / 1000).toFixed(2);
    console.log(
      `[BACKFILL] Complete — processed: ${processed}, archived: ${archived}, errors: ${errors} (${duration}s)`,
    );

    return { processed, archived, errors };
  },
  deleteDuplicateMessagesByID,

  async saveMessageToMongo(
    message: Message,
    mongo: import("mongodb").MongoClient,
    collectionName: string = "Messages",
  ) {
    await writeLiveMessage(message, mongo, collectionName);
  },
  async updateMessageInMongo(
    edited: Message | PartialMessage,
    mongo: import("mongodb").MongoClient,
    collectionName: string = "Messages",
  ) {
    // An uncached edit arrives partial: archive the whole message or nothing.
    const message = edited.partial
      ? await edited.fetch().catch(() => null)
      : edited;
    if (!message) return;
    // An edit whose create was missed is archived whole.
    await writeLiveMessage(message, mongo, collectionName, {
      replaceAll: true,
    });
  },
  /**
   * Sync only the reactions field for a message to MongoDB.
   * Called from Discord reaction add/remove event handlers.
   */
  async syncReactionsToMongo(
    reactionMessage: Message,
    mongo: import("mongodb").MongoClient,
    collectionName: string = "Messages",
  ) {
    try {
      const db = mongo.db(MONGO_DB_NAME);
      const collection = db.collection(collectionName);
      const transformedReactions = reactionMessage.reactions.cache.map(
        (r: MessageReaction) => transformReaction(r),
      );
      await inMessageOrder([reactionMessage.id], async () => {
        await writeOrKeep(`Reactions of message ${reactionMessage.id}`, () =>
          collection.updateOne(
            { id: reactionMessage.id },
            { $set: { reactions: transformedReactions } },
          ),
        );
        noteLiveReactions(reactionMessage.id, transformedReactions);
      });
    } catch (error: unknown) {
      console.warn(
        `[syncReactionsToMongo] Failed for message ${reactionMessage.id}: ${errorMessage(error)}`,
      );
    }
  },
};

export default MessageArchive;
