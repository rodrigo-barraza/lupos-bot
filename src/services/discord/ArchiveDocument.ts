// ============================================================
// ArchiveDocument — what the archive stores of a message, and how
// ============================================================
// Every archive write, live or from history, goes through these two: the
// document with its media copied, and the update that never writes less
// over more.
// ============================================================

import type { Message } from "discord.js";
import MediaArchivalService from "#root/services/MediaArchivalService.ts";
import { errorMessage } from "#root/services/discord/errors.ts";
import { transformMessageRoot } from "#root/services/discord/transformers.ts";
import { isMessageContentWithheld } from "#root/wrappers/DiscordWrapper.ts";

/**
 * Archive fields that carry message content. Discord sends them empty when
 * it withholds content (no MessageContent intent), so an edit or re-save
 * must not write those empties over what the archive already holds.
 */
export const CONTENT_FIELDS = [
  "content",
  "cleanContent",
  "embeds",
  "attachments",
  "components",
  "poll",
  "messageSnapshots",
];

/**
 * Fields that change over a message's life: every write refreshes them,
 * so a document first archived without its text gets it on the next save.
 */
const REFRESHED_FIELDS = [
  ...CONTENT_FIELDS,
  "mediaArchive",
  "reactions",
  "editedAt",
  "editedTimestamp",
  "pinned",
  "member",
];

/**
 * The one update every archive write uses. Refreshed fields go in `$set`
 * (all fields with `replaceAll`), the rest only on insert, so the two never
 * overlap. Content Discord withheld is never written over stored content:
 * a new document is marked `contentWithheld`, and a readable copy clears it.
 */
export function archiveUpdate(
  message: Message,
  document: Record<string, unknown>,
  { replaceAll = false }: { replaceAll?: boolean } = {},
): Record<string, Record<string, unknown>> {
  const withheld = isMessageContentWithheld(message);
  const refreshed = replaceAll ? Object.keys(document) : REFRESHED_FIELDS;
  const set: Record<string, unknown> = {};
  for (const key of refreshed) {
    // A REST fetch knows no member for a departed or uncached author:
    // nothing known never overwrites what the archive holds.
    if (document[key] === null || document[key] === undefined) continue;
    if (withheld && (CONTENT_FIELDS.includes(key) || key === "mediaArchive")) {
      continue;
    }
    set[key] = document[key];
  }
  const insert: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(document)) {
    if (!(key in set)) insert[key] = value;
  }
  if (withheld) insert.contentWithheld = true;
  return {
    ...(Object.keys(insert).length > 0 && { $setOnInsert: insert }),
    ...(Object.keys(set).length > 0 && { $set: set }),
    ...(!withheld && { $unset: { contentWithheld: "" } }),
  };
}

/**
 * What the archive stores for a message, its media copied to MinIO
 * (content-addressable, deduped by SHA-256) and linked from there. Media
 * that cannot be copied never keeps the message out of the archive.
 */
export async function archiveDocument(
  message: Message,
): Promise<Record<string, unknown>> {
  const document = transformMessageRoot(message);
  if (!MediaArchivalService.isAvailable()) return document;
  try {
    const archiveMap = await MediaArchivalService.archiveMessageMedia(message);
    if (Object.keys(archiveMap).length > 0) {
      document.mediaArchive = archiveMap;
      MediaArchivalService.rewriteDocumentUrls(document, archiveMap);
    }
  } catch (error: unknown) {
    console.warn(
      `📦 Media archival failed for message ${message.id}: ${errorMessage(error)}`,
    );
  }
  return document;
}
