// ============================================================
// ImageRules — the in-world properties of Lupos's pictures
// ============================================================
// A picture's creator can give its subjects properties ("his neck cannot
// be cut by anything"). tools-service reads them out of the creator's
// words when the picture is drawn and returns them with the image; this
// module keeps them, keyed to the Discord message that carried the
// picture and to the exact bytes of the file, and finds them again when a
// later turn edits that picture: a reply to it, a picture further up the
// reply chain, or the same file uploaded again.
//
// What a turn sends Prism (agentContext.imageRules) is built here from
// this record alone, never from what anyone typed, so a property can only
// be set by drawing and only changed through the referee.
// ============================================================

import { createHash } from "node:crypto";

import type { Attachment, Message } from "discord.js";
import type { MongoClient } from "mongodb";

import { MONGO_DB_NAME } from "#root/constants.ts";
import { readCapped } from "#root/utilities/GuardedFetch.ts";

export const IMAGE_RULES_COLLECTION = "ImageRules";

export interface ImageProperty {
  rule: string;
  broad?: boolean;
}

export interface ImageSubject {
  name: string;
  properties: ImageProperty[];
}

export interface ImageRules {
  creatorUserId: string | null;
  subjects: ImageSubject[];
}

export interface ImageRulesRecord {
  messageId: string;
  guildId: string | null;
  channelId: string;
  sha256: string | null;
  rules: ImageRules;
  parentMessageIds: string[];
  createdAt: Date;
}

/** A picture an edit starts from: what is kept of it is found by either. */
export interface PictureSource {
  /** The message that carries it. */
  messageId: string;
  /** Its files' fingerprints, when it may be a drawing posted anew. */
  sha256s: string[];
}

/** What a turn tells Prism about the pictures it may draw or edit. */
export type ImageRulesContext =
  | { mode: "create"; creatorWords: string }
  | { mode: "edit"; rules: ImageRules; sourceMessageIds: string[] };

// A remix of several ruled pictures still stays within the caps tools-
// service applies; the first sources (the replied-to picture) win.
const MAX_SUBJECTS = 4;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const UPLOADS_READ_AT_ONCE = 4;
const UPLOAD_FETCH_TIMEOUT_MS = 8_000;

export function sha256Of(bytes: Buffer | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function collection(mongo: MongoClient) {
  return mongo
    .db(MONGO_DB_NAME)
    .collection<ImageRulesRecord>(IMAGE_RULES_COLLECTION);
}

/** True when the value is the rules shape tools-service returns. */
export function isImageRules(value: unknown): value is ImageRules {
  if (!value || typeof value !== "object") return false;
  const subjects = (value as { subjects?: unknown }).subjects;
  return (
    Array.isArray(subjects) &&
    subjects.length > 0 &&
    subjects.every(
      (subject) =>
        subject &&
        typeof subject.name === "string" &&
        Array.isArray(subject.properties) &&
        subject.properties.every(
          (property: unknown) =>
            typeof (property as ImageProperty)?.rule === "string",
        ),
    )
  );
}

/**
 * One rule set for an edit that draws on several ruled pictures. Each
 * subject keeps its own properties; a subject named in two sources keeps
 * the first source's. The creator is the first source's: they alone may
 * change those rules, and a remix's other properties still bind them.
 */
export function mergeRules(sources: ImageRules[]): ImageRules | null {
  if (sources.length === 0) return null;
  const subjects: ImageSubject[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    for (const subject of source.subjects) {
      const key = subject.name.toLowerCase();
      if (seen.has(key) || subjects.length >= MAX_SUBJECTS) continue;
      seen.add(key);
      subjects.push(subject);
    }
  }
  return subjects.length > 0
    ? { creatorUserId: sources[0].creatorUserId, subjects }
    : null;
}

/** The generate_image result's rules (the last generate_image of the turn). */
export function rulesFromToolResults(
  toolResults: unknown[] | undefined,
): ImageRules | null {
  let found: ImageRules | null = null;
  for (const raw of toolResults ?? []) {
    const toolResult = raw as {
      name?: string;
      result?: { imageRules?: unknown };
    } | null;
    if (toolResult?.name && toolResult.name !== "generate_image") continue;
    const rules = toolResult?.result?.imageRules;
    if (isImageRules(rules)) found = rules;
  }
  return found;
}

/** Matches what is kept of these pictures, by either of its keys. */
export const keptOf = (sources: PictureSource[]) => ({
  $or: [
    { messageId: { $in: sources.map(({ messageId }) => messageId) } },
    { sha256: { $in: sources.flatMap(({ sha256s }) => sha256s) } },
  ],
});

/** The records of these pictures, in the order the pictures are given. */
export async function rulesOf(
  mongo: MongoClient | null | undefined,
  sources: PictureSource[],
): Promise<ImageRulesRecord[]> {
  if (!mongo || !sources.length) return [];
  const records = await collection(mongo).find(keptOf(sources)).toArray();
  const inOrder = sources
    .flatMap(({ messageId, sha256s }) => [messageId, ...sha256s])
    .flatMap((key) =>
      records.filter(
        ({ messageId, sha256 }) => messageId === key || sha256 === key,
      ),
    );
  return [...new Set(inOrder)];
}

/** The fingerprints of pictures somebody uploaded. */
export async function uploadHashesOf(
  uploads: Attachment[],
  fetchBytes: (url: string) => Promise<Buffer | null> = fetchUploadBytes,
): Promise<string[]> {
  const pictures = uploads
    .filter(({ contentType }) => contentType?.startsWith("image/"))
    .filter(({ size }) => !size || size <= MAX_UPLOAD_BYTES);
  const hashes: string[] = [];
  for (let next = 0; next < pictures.length; next += UPLOADS_READ_AT_ONCE) {
    const files = await Promise.all(
      pictures
        .slice(next, next + UPLOADS_READ_AT_ONCE)
        .map(({ url }) => fetchBytes(url)),
    );
    hashes.push(...files.flatMap((bytes) => (bytes ? [sha256Of(bytes)] : [])));
  }
  return hashes;
}

async function fetchUploadBytes(url: string): Promise<Buffer | null> {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(UPLOAD_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    return await readCapped(response, MAX_UPLOAD_BYTES);
  } catch {
    return null;
  }
}

/**
 * The turn's imageRules context: an edit when any picture it draws on has
 * a record, else a fresh picture whose properties come from the
 * requester's own words.
 */
export function imageRulesContext(
  records: ImageRulesRecord[],
  requesterWords: string,
): ImageRulesContext | null {
  const rules = mergeRules(records.map((record) => record.rules));
  if (rules) {
    return {
      mode: "edit",
      rules,
      sourceMessageIds: [...new Set(records.map((record) => record.messageId))],
    };
  }
  const words = (requesterWords || "").trim();
  return words ? { mode: "create", creatorWords: words } : null;
}

let indexesReady: Promise<void> | null = null;

/** Keep the rules of a picture Lupos just posted. */
export async function recordImageRules(
  mongo: MongoClient | null | undefined,
  sentMessage: Message,
  rules: ImageRules,
  imageBytes: Buffer | null,
  parentMessageIds: string[],
): Promise<void> {
  if (!mongo) return;
  indexesReady ??= ensureImageRulesIndexes(mongo).catch(() => {
    indexesReady = null;
  });
  await indexesReady;
  await collection(mongo).updateOne(
    { messageId: sentMessage.id },
    {
      $set: {
        messageId: sentMessage.id,
        guildId: sentMessage.guildId ?? null,
        channelId: sentMessage.channelId,
        sha256: imageBytes ? sha256Of(imageBytes) : null,
        rules,
        parentMessageIds,
        createdAt: new Date(),
      },
    },
    { upsert: true },
  );
}

/** Indexes for the two lookups: by message, and by an uploaded file's bytes. */
export async function ensureImageRulesIndexes(
  mongo: MongoClient | null | undefined,
): Promise<void> {
  if (!mongo) return;
  const rules = collection(mongo);
  await Promise.all([
    rules.createIndex({ messageId: 1 }, { unique: true }),
    rules.createIndex({ sha256: 1 }, { sparse: true }),
  ]);
}
