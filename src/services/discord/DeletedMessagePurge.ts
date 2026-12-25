// ============================================================
// DeletedMessagePurge — find what Discord no longer has, one by one
// ============================================================
// Asks Discord for every archived message of the given users, and marks
// deleted the ones it does not know any more.
// ============================================================

import { RESTJSONErrorCodes } from "discord.js";
import type { Client, GuildBasedChannel, TextChannel } from "discord.js";
import type { Document, MongoClient } from "mongodb";
import { MONGO_DB_NAME, EXCLUDE_SOFT_DELETED } from "#root/constants.ts";
import { markMissing } from "#root/services/discord/ArchiveWrites.ts";

/** Options for purgeDeletedMessagesForUsers */
interface PurgeOptions {
  collectionName?: string;
  concurrencyLimit?: number;
}

interface PurgeCounts {
  verified: number;
  deleted: number;
  errors: number;
}

function groupIdsByChannel(mongoMessages: Document[]): Map<string, string[]> {
  const byChannel = new Map<string, string[]>();
  for (const document of mongoMessages) {
    const chId = document.channelId as string;
    if (!byChannel.has(chId)) {
      byChannel.set(chId, []);
    }
    byChannel.get(chId)!.push(document.id as string);
  }
  return byChannel;
}

async function checkMessage(channel: GuildBasedChannel, msgId: string) {
  try {
    await (channel as TextChannel).messages.fetch(msgId);
    return { exists: true, id: msgId };
  } catch (error: unknown) {
    const discordError = error as Error & { code?: number };
    if (discordError.code === RESTJSONErrorCodes.UnknownMessage) {
      return { exists: false, id: msgId };
    }
    // Other errors (permissions, rate limit) — don't assume deleted
    throw error;
  }
}

/** The messages of a channel that are gone; the others are counted. */
async function findOrphans(
  channel: GuildBasedChannel,
  messageIds: string[],
  concurrencyLimit: number,
  counts: PurgeCounts,
): Promise<string[]> {
  const orphanIds: string[] = [];

  // Process in concurrency-limited chunks
  for (let i = 0; i < messageIds.length; i += concurrencyLimit) {
    const chunk = messageIds.slice(i, i + concurrencyLimit);
    const results = await Promise.allSettled(
      chunk.map((msgId: string) => checkMessage(channel, msgId)),
    );

    for (const result of results) {
      if (result.status === "fulfilled") {
        if (result.value.exists) {
          counts.verified++;
        } else {
          orphanIds.push(result.value.id);
        }
      } else {
        counts.errors++;
        console.warn(
          `  [CLEANUP] Error checking message in #${channel.name}: ${result.reason?.message}`,
        );
      }
    }
  }
  return orphanIds;
}

/**
 * Soft-delete orphaned messages for specific users.
 * Queries MongoDB for all messages by the given user IDs, then verifies
 * each one against Discord. Messages that no longer exist (404/10008)
 * are soft-deleted in MongoDB (isDeleted + deletedAt).
 */
export async function purgeDeletedMessagesForUsers(
  client: Client,
  mongo: MongoClient,
  guildId: string,
  userIds: string[],
  options: PurgeOptions = {},
): Promise<PurgeCounts> {
  const { collectionName = "Messages", concurrencyLimit = 5 } = options;

  const startTime = Date.now();
  const db = mongo.db(MONGO_DB_NAME);
  const collection = db.collection(collectionName);
  const guild = client.guilds.cache.get(guildId);
  const counts: PurgeCounts = { verified: 0, deleted: 0, errors: 0 };

  if (!guild) {
    console.error(`[CLEANUP] Guild ${guildId} not found`);
    return counts;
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
  if (mongoMessages.length === 0) return counts;

  // Group by channel for efficient processing
  for (const [channelId, messageIds] of groupIdsByChannel(mongoMessages)) {
    const channel = guild.channels.cache.get(channelId);
    if (!channel) {
      console.warn(
        `  [CLEANUP] Channel ${channelId} not in cache — skipping ${messageIds.length} message(s)`,
      );
      counts.errors += messageIds.length;
      continue;
    }

    const orphanIds = await findOrphans(
      channel,
      messageIds,
      concurrencyLimit,
      counts,
    );
    if (orphanIds.length > 0) {
      const unmarked = await markMissing(mongo, orphanIds);
      const marked = orphanIds.length - unmarked;
      counts.deleted += marked;
      counts.errors += unmarked;
      console.log(
        `  [CLEANUP] #${channel.name}: Soft-deleted ${marked} message(s)`,
      );
    } else {
      console.log(
        `  [CLEANUP] #${channel.name}: All ${messageIds.length} message(s) still exist`,
      );
    }
  }

  const duration = ((Date.now() - startTime) / 1000).toFixed(2);
  console.log(
    `[CLEANUP] Complete — verified: ${counts.verified}, deleted: ${counts.deleted}, errors: ${counts.errors} (${duration}s)`,
  );
  return counts;
}
