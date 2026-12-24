#!/usr/bin/env node
// ============================================================
// Mark Deleted Messages
// ============================================================
// Marks archived messages as deleted (isDeleted, deletedAt) from a list of
// ids, for deletions Discord reported while nothing recorded them. No
// document is removed, one already marked keeps its deletedAt, and running
// the same list again changes nothing.
//
// The file holds one message per line: "channelId messageId".
//
// Usage:
//   node src/scripts/mark-deleted-messages.ts deletes.txt            # preview only
//   node src/scripts/mark-deleted-messages.ts deletes.txt --apply    # write
// ============================================================

import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { MongoClient } from "mongodb";
import type { Collection, Document } from "mongodb";
import { createVaultClient } from "@rodrigo-barraza/utilities-library/vault";
import { EXCLUDE_SOFT_DELETED, MONGO_DB_NAME } from "#root/constants.ts";
import { DISCORD_SNOWFLAKE_PATTERN } from "#root/constants/DiscordActionConstants.ts";
import { errorMessage } from "#root/services/discord/errors.ts";

const BATCH_SIZE = 500;

/** channelId → the ids of its messages, each once. */
export type DeletionList = Map<string, string[]>;

/** Read the list; lines that are not two ids come back by line number. */
export function parseDeletionList(text: string): {
  deletions: DeletionList;
  malformedLines: number[];
} {
  const channels = new Map<string, Set<string>>();
  const malformedLines: number[] = [];
  for (const [index, rawLine] of text.split("\n").entries()) {
    const line = rawLine.trim();
    if (!line) continue;
    const ids = line.split(/\s+/);
    if (
      ids.length !== 2 ||
      !ids.every((id) => DISCORD_SNOWFLAKE_PATTERN.test(id))
    ) {
      malformedLines.push(index + 1);
      continue;
    }
    const [channelId, messageId] = ids;
    const messageIds = channels.get(channelId) ?? new Set<string>();
    channels.set(channelId, messageIds.add(messageId));
  }
  const deletions = new Map(
    [...channels].map(([channelId, ids]) => [channelId, [...ids]]),
  );
  return { deletions, malformedLines };
}

/**
 * Mark every listed message that the archive still holds as live. Without
 * `apply` nothing is written and `marked` is what would have been.
 */
export async function markListedDeletions(
  collection: Collection<Document>,
  deletions: DeletionList,
  { apply = false, now = new Date() }: { apply?: boolean; now?: Date } = {},
): Promise<{ listed: number; marked: number }> {
  let listed = 0;
  let marked = 0;
  for (const [channelId, messageIds] of deletions) {
    listed += messageIds.length;
    for (let start = 0; start < messageIds.length; start += BATCH_SIZE) {
      const filter = {
        channelId,
        id: { $in: messageIds.slice(start, start + BATCH_SIZE) },
        ...EXCLUDE_SOFT_DELETED,
      };
      if (apply) {
        const result = await collection.updateMany(filter, {
          $set: { isDeleted: true, deletedAt: now },
        });
        marked += result.modifiedCount;
      } else {
        marked += await collection.countDocuments(filter);
      }
    }
  }
  return { listed, marked };
}

/** The address given for this run; the vault is asked only without one. */
export async function archiveAddress(): Promise<string> {
  const mongoUri =
    process.env.MONGO_URI || (await createVaultClient().fetch()).MONGO_URI;
  if (!mongoUri) throw new Error("MONGO_URI is not set");
  return mongoUri;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const listPath = args.find((argument) => !argument.startsWith("--"));
  if (!listPath) {
    throw new Error("Usage: mark-deleted-messages.ts <file> [--apply]");
  }

  const { deletions, malformedLines } = parseDeletionList(
    fs.readFileSync(listPath, "utf-8"),
  );
  if (malformedLines.length > 0) {
    throw new Error(
      `Not "channelId messageId" on line(s) ${malformedLines.join(", ")}`,
    );
  }

  const mongoClient = new MongoClient(await archiveAddress());
  try {
    await mongoClient.connect();
    const { listed, marked } = await markListedDeletions(
      mongoClient.db(MONGO_DB_NAME).collection("Messages"),
      deletions,
      { apply },
    );
    console.log(
      apply
        ? `✅ Marked ${marked} of ${listed} listed message(s) deleted`
        : `🔍 Dry run: would mark ${marked} of ${listed} listed message(s) deleted. Add --apply to write.`,
    );
  } finally {
    await mongoClient.close();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    await main();
  } catch (error: unknown) {
    console.error(`❌ ${errorMessage(error)}`);
    process.exitCode = 1;
  }
}
