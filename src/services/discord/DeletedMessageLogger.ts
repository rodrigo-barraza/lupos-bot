// ============================================================
// DeletedMessageLogger — Deleted Message Audit Trail
// ============================================================
// Handles the Discord `messageDelete` and `messageDeleteBulk` events by:
// 1. Removing the message from the processing queue if pending
// 2. Marking it as cancelled for in-flight processing
// 3. Soft-deleting it in MongoDB (isDeleted + deletedAt) so the
//    Messages collection retains a full audit trail
// 4. Taking what came from it out of the looks (LookUpkeep)
// 5. Reporting it in the #deleted-messages audit channel
//    (DeletedMessageAudit)
//
// Every step works from the id alone: Discord sends no more than that for
// a message this process does not hold, and a deleted message can no
// longer be fetched.
// ============================================================

import ChannelSessionCache from "#root/services/discord/ChannelSessionCache.ts";
import {
  hasRunningTurnIn,
  noteMessageChanged,
} from "#root/services/discord/TurnSteering.ts";
import { forgetLend } from "#root/services/discord/LentMessages.ts";
import {
  askIdsOnTarget,
  deliveryTargetOf,
} from "#root/services/discord/ContextAsk.ts";
import type {
  Client,
  GuildTextBasedChannel,
  Message,
  PartialMessage,
  ReadonlyCollection,
} from "discord.js";
import { Events } from "discord.js";
import type { MongoClient } from "mongodb";
import config from "#root/config.ts";
import DiscordState from "#root/services/discord/DiscordState.ts";
import { markMessagesDeleted } from "#root/services/discord/ArchiveWrites.ts";
import DeletedMessageAudit, {
  deletedFromArchive,
  deletedFromMessage,
} from "#root/services/discord/DeletedMessageAudit.ts";
import { errorMessage } from "#root/services/discord/errors.ts";
import { withdrawMessages } from "#root/services/looks/LookUpkeep.ts";

/**
 * Forget a deleted message in this process, by its id alone: its queued
 * and running replies and every right-click ask on it are cancelled (and
 * taken out of the queue), and any channel session, running turn or lent
 * copy that holds its words lets them go. Every delete road calls it (one
 * message, a bulk purge, and the message process, which hears deletes
 * only for this).
 */
export function forgetDeletedMessage(
  channelId: string,
  messageId: string,
): void {
  const cancelled = new Set([messageId, ...askIdsOnTarget(messageId)]);
  const before = DiscordState.queuedData.length;
  for (let i = DiscordState.queuedData.length - 1; i >= 0; i--) {
    const queued = DiscordState.queuedData[i].message as Message | undefined;
    // An ask is matched by its target too, however long it has waited.
    if (
      queued?.id &&
      (cancelled.has(queued.id) || deliveryTargetOf(queued).id === messageId)
    ) {
      cancelled.add(queued.id);
      DiscordState.queuedData.splice(i, 1);
    }
  }
  if (DiscordState.queuedData.length < before) {
    console.log(
      `🗑️ [DeletedMessageLogger] Removed deleted message ${messageId} (and its asks) from the pending queue.`,
    );
    // Nothing left to answer here: the typing indicator goes too.
    const pending = DiscordState.queuedData.some(
      (q) => (q.message as Message | undefined)?.channel?.id === channelId,
    );
    const interval = DiscordState.typingIntervals[channelId];
    if (!pending && !hasRunningTurnIn(channelId) && interval) {
      clearInterval(interval);
      delete DiscordState.typingIntervals[channelId];
    }
  }
  for (const id of cancelled) DiscordState.markCancelled(id);
  ChannelSessionCache.invalidateIfContains(channelId, messageId);
  noteMessageChanged(channelId, messageId);
  forgetLend(messageId);
}

/** Soft-delete by id; the reason a write failed is one line, never a stack. */
async function markDeleted(
  mongo: MongoClient,
  messageIds: string[],
): Promise<void> {
  try {
    const marked = await markMessagesDeleted(mongo, messageIds);
    if (marked > 0) {
      console.log(
        `🗑️ [DeletedMessageLogger] Soft-deleted ${messageIds.length === 1 ? `message ${messageIds[0]}` : `${marked} of ${messageIds.length} messages`} in MongoDB`,
      );
    }
  } catch (dbError: unknown) {
    console.warn(
      `🗑️ [DeletedMessageLogger] MongoDB soft-delete failed for ${messageIds.length} message(s): ${errorMessage(dbError)}`,
    );
  }
}

/** Whether deletions in this channel are reported in the audit channel. */
function isAudited(guildId: string | null, channelId: string): boolean {
  return (
    guildId === config.GUILD_ID_PRIMARY &&
    channelId !== config.CHANNEL_ID_DELETED_MESSAGES &&
    channelId !== config.CHANNEL_ID_HIGHLIGHTS
  );
}

/**
 * Handle a message deletion event.
 * - Removes from pending queue
 * - Marks as cancelled for in-flight processing
 * - Soft-deletes in MongoDB (sets isDeleted + deletedAt)
 * - Takes what came from it out of the looks
 * - Posts audit embed in #deleted-messages, from the archive's copy when
 *   this process no longer holds the message
 */
async function handleMessageDelete(
  client: Client,
  mongo: MongoClient,
  message: Message | PartialMessage,
) {
  forgetDeletedMessage(message.channelId, message.id);
  await markDeleted(mongo, [message.id]);
  await withdrawMessages([message.id]);

  if (!isAudited(message.guildId, message.channelId)) return;
  const deleted = message.partial
    ? await deletedFromArchive(mongo, message.id)
    : deletedFromMessage(message);
  if (deleted) await DeletedMessageAudit.report(client, deleted);
}

/**
 * Handle a purge: every message at once, by a ban or a moderation bot. It
 * is reported as a count, never message by message.
 */
async function handleMessageBulkDelete(
  client: Client,
  mongo: MongoClient,
  messages: ReadonlyCollection<string, Message | PartialMessage>,
  channel: GuildTextBasedChannel,
) {
  const messageIds = [...messages.keys()];
  for (const id of messageIds) forgetDeletedMessage(channel.id, id);
  await markDeleted(mongo, messageIds);
  await withdrawMessages(messageIds);
  if (isAudited(channel.guildId, channel.id)) {
    DeletedMessageAudit.reportCount(client, channel.id, messageIds.length);
  }
}

/** Hear purges for the archive, beside the single deletions. */
function archivePurges(client: Client, mongo: MongoClient) {
  client.on(Events.MessageBulkDelete, (messages, channel) => {
    void handleMessageBulkDelete(client, mongo, messages, channel).catch(
      (error: unknown) =>
        console.error(
          `❌ [DeletedMessageLogger] Purge of ${messages.size} message(s) not handled: ${errorMessage(error)}`,
        ),
    );
  });
}

/** Hear every deletion, one message or a purge, only to forget it here. */
function forgetOnDelete(client: Client) {
  client.on(Events.MessageDelete, (message) =>
    forgetDeletedMessage(message.channelId, message.id),
  );
  return client.on(Events.MessageBulkDelete, (messages, channel) => {
    for (const id of messages.keys()) forgetDeletedMessage(channel.id, id);
  });
}

export default {
  handleMessageDelete,
  handleMessageBulkDelete,
  archivePurges,
  forgetOnDelete,
  forgetDeletedMessage,
};
