// ============================================================
// MediaBackfill — copy the media of messages archived without it
// ============================================================
// Finds archived messages that still point at Discord's own links, copies
// what those hold, and links the copies.
// ============================================================

import { RESTJSONErrorCodes } from "discord.js";
import type { Client, Message, TextChannel } from "discord.js";
import type {
  Collection as MongoCollection,
  Document,
  Filter,
  MongoClient,
} from "mongodb";
import { MONGO_DB_NAME, EXCLUDE_SOFT_DELETED } from "#root/constants.ts";
import MediaArchivalService from "#root/services/MediaArchivalService.ts";
import { inMessageOrder } from "#root/services/discord/ArchiveWrites.ts";
import { errorMessage } from "#root/services/discord/errors.ts";
import { transformMessageRoot } from "#root/services/discord/transformers.ts";

/** Options for backfillMediaArchive */
interface BackfillOptions {
  collectionName?: string;
  authorIds?: string[] | null;
  guildId?: string | null;
  channelId?: string | null;
  forceRetry?: boolean;
  batchSize?: number;
}

interface BackfillCounts {
  processed: number;
  archived: number;
  errors: number;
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

/** Messages with media but no/empty mediaArchive */
function backfillQuery({
  authorIds,
  guildId,
  channelId,
  forceRetry,
}: BackfillOptions): Filter<Document> {
  const archiveConditions: Filter<Document>[] = [
    { mediaArchive: { $exists: false } },
  ];
  // forceRetry: also re-process messages that were previously marked
  // with empty mediaArchive (e.g. URLs were expired during prior attempts)
  if (forceRetry) {
    archiveConditions.push({ mediaArchive: { $eq: {} } });
  }

  const query: Filter<Document> = {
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
  return query;
}

function groupByChannel(docs: Document[]): Map<string, Document[]> {
  const byChannel = new Map<string, Document[]>();
  for (const document of docs) {
    const chId = document.channelId as string;
    if (!byChannel.has(chId)) {
      byChannel.set(chId, []);
    }
    byChannel.get(chId)!.push(document);
  }
  return byChannel;
}

/** Copy the media of a channel's messages, one after the other. */
async function backfillChannel(
  channel: TextChannel,
  channelDocs: Document[],
  collection: MongoCollection<Document>,
  counts: BackfillCounts,
  totalCount: number,
): Promise<void> {
  for (const document of channelDocs) {
    counts.processed++;

    try {
      const hadMedia = await inMessageOrder([document.id], () =>
        backfillMessageMedia(channel, document, collection),
      );
      if (hadMedia) counts.archived++;

      if (counts.processed % 25 === 0) {
        console.log(
          `  [BACKFILL] Progress: ${counts.processed}/${totalCount} processed, ${counts.archived} archived`,
        );
      }
    } catch (error: unknown) {
      counts.errors++;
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

/**
 * Backfill media archive for messages that still have Discord CDN URLs.
 * Finds messages missing `mediaArchive` that have attachments, downloads
 * the media to MinIO, and updates the document with permanent URLs.
 */
export async function backfillMediaArchive(
  client: Client,
  mongo: MongoClient,
  options: BackfillOptions = {},
): Promise<BackfillCounts> {
  const { collectionName = "Messages", guildId, batchSize = 50 } = options;
  const counts: BackfillCounts = { processed: 0, archived: 0, errors: 0 };

  if (!MediaArchivalService.isAvailable()) {
    console.error("[BACKFILL] MinIO not available — cannot backfill media");
    return counts;
  }

  const startTime = Date.now();
  const db = mongo.db(MONGO_DB_NAME);
  const collection = db.collection(collectionName);

  const query = backfillQuery(options);
  const totalCount = await collection.countDocuments(query);
  console.log(
    `[BACKFILL] Found ${totalCount} message(s) needing media archival`,
  );
  if (totalCount === 0) return counts;

  // Load all docs, group by channel
  const docs = await collection.find(query).batchSize(batchSize).toArray();
  const guild = guildId ? client.guilds.cache.get(guildId) : null;

  for (const [channelId, channelDocs] of groupByChannel(docs)) {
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
        counts.processed++;
      }
      continue;
    }
    await backfillChannel(
      channel as TextChannel,
      channelDocs,
      collection,
      counts,
      totalCount,
    );
  }

  const duration = ((Date.now() - startTime) / 1000).toFixed(2);
  console.log(
    `[BACKFILL] Complete — processed: ${counts.processed}, archived: ${counts.archived}, errors: ${counts.errors} (${duration}s)`,
  );
  return counts;
}
