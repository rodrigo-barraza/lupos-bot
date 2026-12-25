// ============================================================
// MessageArchive — what is said on Discord, kept in Mongo
// ============================================================
// The archive's one address: it writes each message as it is said, edited
// and reacted to, and offers the runs over a whole server: the scrape of
// its history, the search for deleted messages, and the media backfill.
// DiscordUtilityService delegates to it.
// ============================================================

import type { Message, MessageReaction, PartialMessage } from "discord.js";
import { MONGO_DB_NAME } from "#root/constants.ts";
import {
  archiveDocument,
  archiveUpdate,
} from "#root/services/discord/ArchiveDocument.ts";
import {
  inMessageOrder,
  noteLiveReactions,
  noteLiveSave,
  remarkDeleted,
  writeOrKeep,
} from "#root/services/discord/ArchiveWrites.ts";
import { purgeDeletedMessagesForUsers } from "#root/services/discord/DeletedMessagePurge.ts";
import { errorMessage } from "#root/services/discord/errors.ts";
import { fetchAndSaveAllServerMessages } from "#root/services/discord/HistoryScrape.ts";
import { backfillMediaArchive } from "#root/services/discord/MediaBackfill.ts";
import { transformReaction } from "#root/services/discord/transformers.ts";

/** Options for fetchMessages */
export interface FetchMessagesOptions {
  limit?: number;
  before?: string;
  after?: string;
  around?: string;
  cache?: boolean;
}

/** Write one live message, in order with the other writes about it. */
async function writeLiveMessage(
  live: Message | PartialMessage,
  mongo: import("mongodb").MongoClient,
  collectionName: string,
  options: { replaceAll?: boolean } = {},
): Promise<void> {
  await inMessageOrder([live.id], async () => {
    // An uncached edit arrives partial: archive the whole message or nothing.
    const message = live.partial ? await live.fetch().catch(() => null) : live;
    if (!message) return;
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

const MessageArchive = {
  fetchAndSaveAllServerMessages,
  purgeDeletedMessagesForUsers,
  backfillMediaArchive,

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
    // An edit whose create was missed is archived whole.
    await writeLiveMessage(edited, mongo, collectionName, {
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
