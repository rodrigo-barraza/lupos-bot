// ============================================================
// DrawingCasts — who is in the drawings he posted
// ============================================================
// Kept by the message that carries the drawing, and by its exact file for
// when somebody uploads it again. In an edit of it, the
// people already there stay as they were drawn: only those who join are
// given their look.
// ============================================================

import type { Message } from "discord.js";
import type { MongoClient } from "mongodb";

import { MONGO_DB_NAME } from "#root/constants.ts";
import { isSnowflake } from "#root/services/discord/AgentActionGuards.ts";
import { sha256Of } from "#root/services/discord/ImageRules.ts";

interface DrawingCast {
  messageId: string;
  guildId: string | null;
  userIds: string[];
  /** The file's fingerprint, when he had its bytes. */
  sha256: string | null;
  createdAt: Date;
}

const collection = (mongo: MongoClient) =>
  mongo.db(MONGO_DB_NAME).collection<DrawingCast>("DrawingCasts");

/** The drawings an edit starts from. */
export interface DrawingSources {
  /** The messages that carry them. */
  sourceIds: string[];
  /** The fingerprints of files uploaded with the request, or it replies to. */
  uploadHashes: string[];
}

/** Everyone in these drawings. */
export async function drawnIn(
  mongo: MongoClient | null | undefined,
  { sourceIds, uploadHashes }: DrawingSources,
): Promise<string[]> {
  if (!mongo || (!sourceIds.length && !uploadHashes.length)) return [];
  try {
    const casts = await collection(mongo)
      .find({
        $or: [
          { messageId: { $in: sourceIds } },
          { sha256: { $in: uploadHashes } },
        ],
      })
      .toArray();
    return [...new Set(casts.flatMap(({ userIds }) => userIds))];
  } catch (error: unknown) {
    console.warn(
      `🪞 [DrawingCasts] Who was drawn is not known: ${(error as Error)?.message ?? error}`,
    );
    return [];
  }
}

/** The people of the last drawing among a turn's tool results. */
export function castFromToolResults(toolResults: unknown[]): string[] {
  const casts = toolResults.flatMap((raw) => {
    const { name, result } = (raw ?? {}) as {
      name?: string;
      result?: { castUserIds?: unknown };
    };
    const ids = name === "generate_image" ? result?.castUserIds : null;
    return Array.isArray(ids) ? [ids.filter(isSnowflake)] : [];
  });
  return casts.at(-1) ?? [];
}

export async function recordDrawingCast(
  mongo: MongoClient,
  carrier: Message,
  userIds: string[],
  image: Buffer | null,
): Promise<void> {
  await collection(mongo).updateOne(
    { messageId: carrier.id },
    {
      $set: {
        guildId: carrier.guildId ?? null,
        userIds,
        sha256: image ? sha256Of(image) : null,
        createdAt: new Date(),
      },
    },
    { upsert: true },
  );
}
