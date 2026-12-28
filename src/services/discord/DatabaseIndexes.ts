// ============================================================
// DatabaseIndexes — the indexes the bot's collections need
// ============================================================
// Each index is ensured on its own: one that cannot be built is logged and
// never keeps the others, or the bot's start, from going on.
// ============================================================

import type {
  Collection,
  CreateIndexesOptions,
  Db,
  Document,
  IndexSpecification,
} from "mongodb";
import { errorMessage } from "#root/services/discord/errors.ts";
import { ensureGameActivityIndexes } from "#root/services/discord/GameActivityIndexes.ts";
import { isDuplicateKeyError } from "#root/utilities/MongoErrors.ts";

type IndexDefinition = [IndexSpecification, CreateIndexesOptions?];

const INDEX_CONFLICT_ERRORS = new Set([85, 86]);

/** What the bot's reads of the Messages archive go through. */
const MESSAGE_INDEXES: IndexDefinition[] = [
  [{ guildId: 1, createdTimestamp: -1 }],
  [{ guildId: 1, channelId: 1, createdTimestamp: -1 }],
  [{ guildId: 1, "mentions.users.id": 1, createdTimestamp: -1 }],
  [{ guildId: 1, "author.id": 1, createdTimestamp: -1 }],
];

const GAME_INDEXES: Record<string, IndexDefinition[]> = {
  GuessWhoGameScore: [
    [{ userId: 1, guildId: 1 }, { unique: true }],
    [{ guildId: 1, score: -1 }],
  ],
  BeatUpGameVotes: [[{ targetId: 1, guildId: 1 }, { unique: true }]],
  BeatUpGameCooldowns: [[{ userId: 1, guildId: 1, type: 1 }, { unique: true }]],
  ShockGameStatistics: [[{ userId: 1, guildId: 1 }, { unique: true }]],
  ActiveStreamers: [[{ userId: 1 }, { unique: true }]],
};

const DAY_SECONDS = 24 * 60 * 60;

/** Indexes of what he keeps of how members look (services/looks). */
const LOOK_INDEXES: Record<string, IndexDefinition[]> = {
  PersonLooks: [[{ guildId: 1, userId: 1 }, { unique: true }]],
  PersonLookChanges: [
    [{ sourceMessageId: 1 }],
    [{ requesterUserId: 1, createdAt: -1 }],
    [{ guildId: 1, userId: 1 }],
    [{ createdAt: 1 }, { expireAfterSeconds: 90 * DAY_SECONDS }],
  ],
  // The remarks he noticed go after 30 days, as the privacy page says.
  PersonLookObservations: [
    [{ guildId: 1, aboutUserId: 1, messageId: 1 }, { unique: true }],
    [{ guildId: 1, authorId: 1 }],
    [{ createdAt: 1 }, { expireAfterSeconds: 30 * DAY_SECONDS }],
  ],
  DrawingCasts: [
    [{ messageId: 1 }, { unique: true }],
    [{ sha256: 1 }],
    [{ createdAt: 1 }, { expireAfterSeconds: 180 * DAY_SECONDS }],
  ],
};

async function ensureIndexes(
  collection: Collection<Document>,
  name: string,
  definitions: IndexDefinition[],
): Promise<void> {
  for (const [keys, options] of definitions) {
    try {
      await collection.createIndex(keys, { background: true, ...options });
    } catch (error: unknown) {
      console.error(
        `⚠️ [DatabaseIndexes] ${name} index ${JSON.stringify(keys)} not ensured: ${errorMessage(error)}`,
      );
    }
  }
}

/** The compound indexes every reader and scraper of an archive shares. */
export async function ensureMessageIndexes(
  collection: Collection<Document>,
  name: string,
): Promise<void> {
  await ensureIndexes(collection, name, MESSAGE_INDEXES);
}

/** Every index the live bot relies on, ensured once it is ready. */
export async function ensureBotIndexes(db: Db): Promise<void> {
  const messages = db.collection("Messages");
  await ensureMessageIndexes(messages, "Messages");
  await ensureIndexes(messages, "Messages", [
    [{ isDeleted: 1 }, { partialFilterExpression: { isDeleted: true } }],
  ]);
  for (const [name, definitions] of Object.entries({
    ...GAME_INDEXES,
    ...LOOK_INDEXES,
  })) {
    await ensureIndexes(db.collection(name), name, definitions);
  }
  try {
    const { mergedDocuments } = await ensureGameActivityIndexes(
      db.collection("GameActivity"),
    );
    if (mergedDocuments > 0) {
      console.log(
        `🔌 [DatabaseIndexes] Merged ${mergedDocuments} duplicate game document(s)`,
      );
    }
  } catch (error: unknown) {
    console.error(
      `⚠️ [DatabaseIndexes] GameActivity indexes not ensured: ${errorMessage(error)}`,
    );
  }
  console.log("🔌 [DatabaseIndexes] Database indexes checked");
}

function mediaHashIndexAdvice(error: unknown): string {
  if (isDuplicateKeyError(error)) {
    return "the collection holds duplicate hashes: merge them, then restart";
  }
  const code = (error as { code?: number } | null)?.code;
  if (code !== undefined && INDEX_CONFLICT_ERRORS.has(code)) {
    return "a non-unique hash index stands in its place: merge duplicate hashes, drop that index, then restart";
  }
  return errorMessage(error);
}

/**
 * The unique index that keeps one MediaHashes document per file. Returns
 * whether it stands; without it media is still archived, only two copies
 * of a file arriving together can both be registered.
 */
export async function ensureMediaHashIndex(
  collection: Collection<Document>,
): Promise<boolean> {
  try {
    await collection.createIndex(
      { hash: 1 },
      { unique: true, background: true },
    );
    console.log("📦 [DatabaseIndexes] MediaHashes unique index ensured");
    return true;
  } catch (error: unknown) {
    console.warn(
      `📦 [DatabaseIndexes] MediaHashes unique index NOT in place: ${mediaHashIndexAdvice(error)}`,
    );
    return false;
  }
}
