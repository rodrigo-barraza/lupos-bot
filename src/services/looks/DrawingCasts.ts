// ============================================================
// DrawingCasts — who is in the drawings he posted
// ============================================================
// Kept by the message that carries the drawing. In an edit of it, the
// people already there stay as they were drawn: only those who join are
// given their look.
// ============================================================

import type { Message } from "discord.js";
import type { MongoClient } from "mongodb";

import { MONGO_DB_NAME } from "#root/constants.ts";
import { isSnowflake } from "#root/services/discord/AgentActionGuards.ts";

interface DrawingCast {
  messageId: string;
  guildId: string | null;
  userIds: string[];
  createdAt: Date;
}

const collection = (mongo: MongoClient) =>
  mongo.db(MONGO_DB_NAME).collection<DrawingCast>("DrawingCasts");

/** Everyone in the drawings these messages carry. */
export async function drawnIn(
  mongo: MongoClient | null | undefined,
  messageIds: string[],
): Promise<string[]> {
  if (!mongo || !messageIds.length) return [];
  try {
    const casts = await collection(mongo)
      .find({ messageId: { $in: messageIds } })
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
): Promise<void> {
  await collection(mongo).updateOne(
    { messageId: carrier.id },
    {
      $set: {
        guildId: carrier.guildId ?? null,
        userIds,
        createdAt: new Date(),
      },
    },
    { upsert: true },
  );
}
