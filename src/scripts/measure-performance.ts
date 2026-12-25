#!/usr/bin/env node
import { MongoClient } from "mongodb";
import type { Collection, Filter, Document, Hint } from "mongodb";
import fs from "fs";

function hydrateEnv() {
  // Dev-only fallback: secrets JSON path is overridable via VAULT_SECRETS_PATH
  // so the script isn't tied to one machine's absolute path.
  const secretsPath =
    process.env.VAULT_SECRETS_PATH ||
    "/home/rodrigo/development/vault_secrets_nas_new.json";
  console.log(`🔌 Hydrating env from ${secretsPath}...`);
  try {
    const secretsContent = fs.readFileSync(secretsPath, "utf-8");
    const secrets = JSON.parse(secretsContent);
    for (const [key, value] of Object.entries(secrets)) {
      if (process.env[key] === undefined) process.env[key] = value as string;
    }
  } catch (err) {
    console.error("⚠️ Failed to load local vault secrets fallback:", err);
  }
}

async function ensureIndexes(messagesCollection: Collection) {
  console.log("🔌 Ensuring compound indexes on Messages collection...");
  await messagesCollection.createIndex(
    { guildId: 1, createdTimestamp: -1 },
    { background: true },
  );
  await messagesCollection.createIndex(
    { guildId: 1, channelId: 1, createdTimestamp: -1 },
    { background: true },
  );
  await messagesCollection.createIndex(
    { guildId: 1, "mentions.users.id": 1, createdTimestamp: -1 },
    { background: true },
  );
  await messagesCollection.createIndex(
    { guildId: 1, "author.id": 1, createdTimestamp: -1 },
    { background: true },
  );
  console.log("🔌 Messages indexes ensured!");
}

/** A guild, an author and a mentioned member to query for, or null. */
async function discoverParameters(messagesCollection: Collection) {
  // Discover an active guild and author
  const activeMessage = await messagesCollection.findOne({
    guildId: { $exists: true },
    "author.id": { $exists: true },
  });
  if (!activeMessage) {
    console.error(
      "❌ No messages found in database to extract test parameters!",
    );
    return null;
  }

  const guildId = activeMessage.guildId;
  const authorId = activeMessage.author.id;
  const authorUsername = activeMessage.author.username;
  console.log(`   * Guild ID: ${guildId}`);
  console.log(`   * Author: ${authorUsername} (${authorId})`);

  // Discover an active mention
  const mentionMessage = await messagesCollection.findOne({
    guildId,
    "mentions.users.0": { $exists: true },
  });

  let targetUserMentionId = authorId;
  let targetUserMentionUsername = authorUsername;

  if (
    mentionMessage &&
    mentionMessage.mentions &&
    mentionMessage.mentions.users.length > 0
  ) {
    targetUserMentionId = mentionMessage.mentions.users[0].id;
    targetUserMentionUsername = mentionMessage.mentions.users[0].username;
  }
  console.log(
    `   * Target Mention User: ${targetUserMentionUsername} (${targetUserMentionId})`,
  );
  console.log();
  return { guildId, authorId, targetUserMentionId };
}

const RULE = "═══════════════════════════════════════════════════════════";

function printTitle(title: string) {
  console.log(RULE);
  console.log(title);
  console.log(RULE);
}

/** Runs one query as `hint` makes it run, and prints what it cost. */
async function explainQuery(
  messagesCollection: Collection,
  filter: Filter<Document>,
  hint: Hint,
  stage: "COLLSCAN" | "IXSCAN",
) {
  const explained = await messagesCollection
    .find(filter)
    .hint(hint)
    .explain("executionStats");
  const stats = explained.executionStats;
  console.log(`   * Execution Time: ${stats.executionTimeMillis} ms`);
  console.log(`   * Docs Examined: ${stats.totalDocsExamined}`);
  console.log(`   * Keys Examined: ${stats.totalKeysExamined}`);
  console.log(`   * Stage: ${stage}`);
  return stats;
}

interface Scenario {
  announcement: string;
  filter: Filter<Document>;
}

/** The same question asked by a full scan and then through an index. */
async function compareScanWithIndex(
  messagesCollection: Collection,
  scan: Scenario,
  indexed: Scenario,
  index: Hint,
) {
  console.log(scan.announcement);
  const scanStats = await explainQuery(
    messagesCollection,
    scan.filter,
    { $natural: 1 },
    "COLLSCAN",
  );
  console.log(indexed.announcement);
  const indexStats = await explainQuery(
    messagesCollection,
    indexed.filter,
    index,
    "IXSCAN",
  );

  const speedup =
    scanStats.executionTimeMillis / Math.max(1, indexStats.executionTimeMillis);
  console.log(`\n🎉 Speedup: ${speedup.toFixed(1)}x faster execution time!`);
  console.log(
    `📉 Documents Examined reduced by: ${(scanStats.totalDocsExamined - indexStats.totalDocsExamined).toLocaleString()} docs!`,
  );
}

async function main() {
  hydrateEnv();

  const mongoUri = process.env.MONGO_URI;
  if (!mongoUri) {
    console.error("❌ MONGO_URI is not set!");
    process.exit(1);
  }

  console.log("🔌 Connecting to MongoDB...");
  const mongoClient = new MongoClient(mongoUri);
  await mongoClient.connect();
  const db = mongoClient.db("lupos");
  const messagesCollection = db.collection("Messages");

  await ensureIndexes(messagesCollection);

  console.log("📊 Discovering test parameters from active messages...");
  const parameters = await discoverParameters(messagesCollection);
  if (!parameters) {
    await mongoClient.close();
    process.exit(1);
  }
  const { guildId, authorId, targetUserMentionId } = parameters;

  // One year lookback
  const unixStartDate = Date.now() - 365 * 24 * 60 * 60 * 1000;
  const createdTimestamp = { $gte: unixStartDate };
  const authorIndex = { guildId: 1, "author.id": 1, createdTimestamp: -1 };
  const withoutIndex =
    "⏳ Running query WITHOUT index (forcing COLLSCAN via natural hint)...";

  printTitle("⏱️  BENCHMARK 1: /mentions Command Query");
  const mentionsFilter = {
    createdTimestamp,
    guildId,
    "mentions.users": {
      $elemMatch: { id: targetUserMentionId },
    },
  };
  await compareScanWithIndex(
    messagesCollection,
    { announcement: withoutIndex, filter: mentionsFilter },
    {
      announcement:
        "\n⚡ Running query WITH index (IXSCAN on mentions.users.id)...",
      filter: mentionsFilter,
    },
    { guildId: 1, "mentions.users.id": 1, createdTimestamp: -1 },
  );

  console.log();
  printTitle("⏱️  BENCHMARK 2: Heatmap/Wordcloud User Activity Query");
  const userActivityFilter = {
    createdTimestamp,
    guildId,
    "author.id": authorId,
    "author.bot": { $ne: true },
  };
  await compareScanWithIndex(
    messagesCollection,
    { announcement: withoutIndex, filter: userActivityFilter },
    {
      announcement: "\n⚡ Running query WITH index (IXSCAN on author.id)...",
      filter: userActivityFilter,
    },
    authorIndex,
  );

  console.log();
  printTitle("⏱️  BENCHMARK 3: Wordcloud Scoping Fix (Unscoped vs Scoped)");
  await compareScanWithIndex(
    messagesCollection,
    {
      announcement:
        "⏳ Running UNSCOPED query (the security & performance bug)...",
      filter: { "author.id": authorId, createdTimestamp },
    },
    {
      announcement: "\n⚡ Running SCOPED query with compound index...",
      filter: { guildId, "author.id": authorId, createdTimestamp },
    },
    authorIndex,
  );
  console.log(`${RULE}\n`);

  await mongoClient.close();
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
