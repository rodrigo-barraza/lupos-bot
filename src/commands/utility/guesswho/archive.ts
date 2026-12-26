/**
 * What a round of Guess Who takes from the message archive: the message to
 * quote, and seven others who could have written it.
 */

import type { Collection, Document } from "mongodb";
import { EXCLUDE_SOFT_DELETED } from "#root/constants.ts";

/** Where and since when a round looks, and who asked for it. */
export interface RoundSearch {
  messages: Collection;
  guildId: string | null;
  channelId: string;
  unixStartDate: number;
  nowTimestamp: number;
  invokerId: string;
}

/** Someone the quote could be from, by the name in the archive. */
export interface Decoy {
  _id: string;
  username: string;
  defaultAvatarURL: string;
}

const DECOY_COUNT = 7;
const maximumAttempts = 15;

/** Up to 100 messages of the channel, from a random moment of the period. */
async function readRandomBatch({
  messages,
  guildId,
  channelId,
  unixStartDate,
  nowTimestamp,
}: RoundSearch): Promise<Document[]> {
  const randomTimestamp =
    unixStartDate + Math.floor(Math.random() * (nowTimestamp - unixStartDate));

  // Query a batch of messages after the random timestamp
  const messageBatch = await messages
    .find({
      ...EXCLUDE_SOFT_DELETED,
      guildId,
      channelId,
      createdTimestamp: { $gte: randomTimestamp },
    })
    .sort({ createdTimestamp: 1 })
    .limit(100)
    .toArray();
  if (messageBatch.length > 0) return messageBatch;

  // If batch is empty, try looking before the random timestamp
  return messages
    .find({
      ...EXCLUDE_SOFT_DELETED,
      guildId,
      channelId,
      createdTimestamp: { $lte: randomTimestamp, $gte: unixStartDate },
    })
    .sort({ createdTimestamp: -1 })
    .limit(100)
    .toArray();
}

function isQuotable(
  messageDocument: Document,
  invokerId: string,
  minLength: number,
): boolean {
  if (messageDocument.author?.bot === true) return false;
  if (messageDocument.author?.id === invokerId) return false;
  if (!messageDocument.content || messageDocument.content === "") return false;
  if (/^[!./]/.test(messageDocument.content)) return false;
  if (messageDocument.content.length < minLength) return false;
  return true;
}

/** Any quotable message of the whole period: slow, and never misses one. */
async function sampleMessage(
  search: RoundSearch,
  minLength: number,
): Promise<Document | null> {
  const match: Record<string, unknown> = {
    ...EXCLUDE_SOFT_DELETED,
    createdTimestamp: { $gte: search.unixStartDate },
    guildId: search.guildId,
    channelId: search.channelId,
    "author.bot": { $ne: true },
    "author.id": { $ne: search.invokerId },
    content: {
      $exists: true,
      $ne: "",
      $not: { $regex: "^[!./]" },
    },
    $expr: {
      $gte: [{ $strLenCP: "$content" }, minLength],
    },
  };
  const fallbackMessages = await search.messages
    .aggregate([{ $match: match }, { $sample: { size: 1 } }])
    .toArray();
  return fallbackMessages.length > 0 ? fallbackMessages[0] : null;
}

/** The message to quote, or null when the period holds none. */
export async function pickMessage(
  search: RoundSearch,
  minLength: number,
): Promise<Document | null> {
  // Try to find a message using the fast random timestamp method
  for (let attemptIndex = 0; attemptIndex < maximumAttempts; attemptIndex++) {
    const messageBatch = await readRandomBatch(search);

    // Filter the batch in-memory for our game requirements
    const validMessages = messageBatch.filter((messageDocument: Document) =>
      isQuotable(messageDocument, search.invokerId, minLength),
    );

    if (validMessages.length > 0) {
      // Pick a random message from the valid messages in this batch
      const randomIndex = Math.floor(Math.random() * validMessages.length);
      return validMessages[randomIndex];
    }
  }

  // Fallback to slow aggregation only if the extremely fast method yields nothing
  return sampleMessage(search, minLength);
}

/** Adds the batch's authors, until there are enough of them. */
function addDecoys(
  uniqueDecoys: Map<string, Decoy>,
  messageBatch: Document[],
  correctUserId: string,
  invokerId: string,
) {
  for (const messageDocument of messageBatch) {
    const author = messageDocument.author;
    if (!author || author.bot === true) continue;

    const authorId = String(author.id);
    if (authorId === correctUserId || authorId === invokerId) continue;

    uniqueDecoys.set(authorId, {
      _id: authorId,
      username: author.username,
      defaultAvatarURL: author.defaultAvatarURL || author.avatar || "",
    });

    if (uniqueDecoys.size === DECOY_COUNT) {
      break;
    }
  }
}

/**
 * Seven other people who wrote in the period, filled up from the newest
 * messages of the public channels whatever their date; null when these
 * searches find fewer.
 */
export async function pickDecoys(
  search: RoundSearch,
  correctUserId: string,
  publicChannels: string[],
): Promise<Decoy[] | null> {
  const uniqueDecoys = new Map<string, Decoy>();

  // Try to find decoy users using fast random timestamp queries
  for (
    let attemptIndex = 0;
    attemptIndex < maximumAttempts && uniqueDecoys.size < DECOY_COUNT;
    attemptIndex++
  ) {
    const decoyMessageBatch = await readRandomBatch(search);
    addDecoys(uniqueDecoys, decoyMessageBatch, correctUserId, search.invokerId);
  }

  // If we still don't have 7 decoys, fetch from recent messages in the guild (very fast index scan)
  if (uniqueDecoys.size < DECOY_COUNT) {
    const recentMessages = await search.messages
      .find({
        ...EXCLUDE_SOFT_DELETED,
        guildId: search.guildId,
        channelId: { $in: publicChannels },
      })
      .sort({ createdTimestamp: -1 })
      .limit(200)
      .toArray();
    addDecoys(uniqueDecoys, recentMessages, correctUserId, search.invokerId);
  }

  const decoyUsers = Array.from(uniqueDecoys.values());
  return decoyUsers.length < DECOY_COUNT ? null : decoyUsers;
}
