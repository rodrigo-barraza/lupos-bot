// ============================================================
// MessageCopies — make one document of a message stored twice
// ============================================================
// Copies of one message differ in what each write happened to reach: one
// is marked deleted, another holds the edit, a third the files. What any
// of them knows is kept, since Discord may not be able to tell it again.
// ============================================================

import type { Document } from "mongodb";
import MediaArchivalService from "#root/services/MediaArchivalService.ts";
import { CONTENT_FIELDS } from "#root/services/discord/ArchiveDocument.ts";

/** What belongs to one version of a message, and is taken from one copy. */
const VERSION_FIELDS = [
  ...CONTENT_FIELDS,
  "editedAt",
  "editedTimestamp",
  "contentWithheld",
];

const isKnown = (value: unknown) => value !== null && value !== undefined;

/** An object id begins with the moment it was made. */
const byAge = (left: Document, right: Document) =>
  String(left._id) < String(right._id) ? -1 : 1;

/** Whether the copy holds any content: Discord may have withheld it. */
function hasContent(copy: Document): boolean {
  return CONTENT_FIELDS.some((field) => {
    const value = copy[field];
    return typeof value === "string" || Array.isArray(value)
      ? value.length > 0
      : isKnown(value);
  });
}

/** Of the copies with content the last edited, and of those the newest. */
function newestVersion(oldestFirst: Document[]): Document {
  return oldestFirst.reduce((best, copy) => {
    const difference =
      Number(hasContent(copy)) - Number(hasContent(best)) ||
      (copy.editedTimestamp ?? 0) - (best.editedTimestamp ?? 0);
    return difference >= 0 ? copy : best;
  });
}

/** Every archived file of the copies; one without an address opens nowhere. */
function archivedMedia(oldestFirst: Document[]): Document | undefined {
  const maps = oldestFirst.map(({ mediaArchive }) => mediaArchive);
  if (!maps.some(isKnown)) return undefined;
  const files = maps.flatMap((map) => Object.entries<Document>(map ?? {}));
  return {
    ...Object.fromEntries(files),
    ...Object.fromEntries(files.filter(([, file]) => file?.publicUrl)),
  };
}

/**
 * The document that stands for all copies of one message, without an `_id`:
 * deleted if any copy is, at the earliest date; the content of the newest
 * edit, its files linked to the archive's; everything else, reactions
 * among it, from the newest copy that knows it.
 */
export function mergeMessageCopies(copies: Document[]): Document {
  const oldestFirst = [...copies].sort(byAge);
  const merged: Document = {};
  for (const copy of oldestFirst) {
    for (const [field, value] of Object.entries(copy)) {
      if (isKnown(value) || !(field in merged)) merged[field] = value;
    }
  }
  delete merged._id;

  const version = newestVersion(oldestFirst);
  for (const field of VERSION_FIELDS) {
    // Cloned: linking the files below must not change the copy itself.
    if (field in version) merged[field] = structuredClone(version[field]);
    else delete merged[field];
  }
  const mediaArchive = archivedMedia(oldestFirst);
  if (mediaArchive) {
    merged.mediaArchive = mediaArchive;
    if (merged.stickers) merged.stickers = structuredClone(merged.stickers);
    MediaArchivalService.rewriteDocumentUrls(merged, mediaArchive);
  }

  if (copies.some((copy) => copy.isDeleted || isKnown(copy.deletedAt))) {
    merged.isDeleted = true;
    const dates = copies.map(({ deletedAt }) => deletedAt).filter(isKnown);
    if (dates.length > 0) {
      merged.deletedAt = dates.reduce((a, b) => (b < a ? b : a));
    }
  }
  return merged;
}
