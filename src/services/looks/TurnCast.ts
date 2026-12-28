// ============================================================
// TurnCast — whose looks this turn's drawing needs
// ============================================================

import type { Guild } from "discord.js";
import type { MongoClient } from "mongodb";

import type { PictureSource } from "#root/services/discord/ImageRules.ts";
import { drawnIn } from "#root/services/looks/DrawingCasts.ts";
import { castBlock, castOf } from "#root/services/looks/LookCast.ts";

export interface TurnCast {
  /** Who is to be drawn and not in the picture yet, by user id. */
  castUserIds: string[];
  /** Who is in the picture being edited: they stay as they were drawn. */
  drawnUserIds: string[];
  /** What he is told of their looks. */
  castContext: string | null;
}

/**
 * The people of a drawing with their looks. `sources` are the pictures it
 * starts from. Never throws: looks that cannot be read
 * leave the drawing as it would be without them.
 */
export async function castForTurn({
  guild,
  userIds,
  sources,
  mongo,
}: {
  guild: Guild | null;
  userIds: string[];
  sources: PictureSource[];
  mongo: MongoClient;
}): Promise<TurnCast> {
  const drawnUserIds = await drawnIn(mongo, sources);
  const castUserIds = userIds.filter((id) => !drawnUserIds.includes(id));
  let castContext: string | null = null;
  if (guild && castUserIds.length) {
    try {
      castContext = castBlock(await castOf(guild, castUserIds));
    } catch (error: unknown) {
      console.warn(
        `🪞 [TurnCast] No looks for this drawing: ${(error as Error)?.message ?? error}`,
      );
    }
  }
  return { castUserIds, drawnUserIds, castContext };
}
