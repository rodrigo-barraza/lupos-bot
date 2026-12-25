// ============================================================
// BotActivityRoutes — what Lupos did in each of the last 24 hours
// ============================================================

import type { Request, Response } from "express";
import { asyncHandler } from "@rodrigo-barraza/utilities-library/express";
import { COLLECTIONS } from "@rodrigo-barraza/utilities-library/taxonomy";
import type { Db } from "mongodb";

/** Starts of the last 24 clock hours, oldest first; the last is running. */
function lastDayHours(now: Date): Date[] {
  const current = new Date(now);
  current.setUTCMinutes(0, 0, 0);
  return Array.from(
    { length: 24 },
    (_, index) => new Date(current.getTime() - (23 - index) * 60 * 60 * 1000),
  );
}

interface HourCount {
  _id: string;
  count: number;
}

interface HourReplies extends HourCount {
  uniqueUserIds: string[];
}

/** Message replies and the accounts replied to, per hour. */
async function readReplies(db: Db, since: Date): Promise<HourReplies[]> {
  // MetricsMessageGeneration uses MongoDB ObjectId for timestamps
  // (no explicit createdAt field), so we filter by _id >= ObjectId(since)
  const { ObjectId } = await import("mongodb");
  const cutoffObjectId = ObjectId.createFromTime(since.getTime() / 1000);

  return (await db
    .collection("MetricsMessageGeneration")
    .aggregate([
      { $match: { _id: { $gte: cutoffObjectId } } },
      {
        $group: {
          _id: {
            $dateToString: {
              format: "%Y-%m-%dT%H:00:00",
              date: { $toDate: "$_id" },
            },
          },
          count: { $sum: 1 },
          uniqueUserIds: { $addToSet: "$userId" },
        },
      },
    ])
    .toArray()) as unknown as HourReplies[];
}

/** How many documents a collection gained per hour, by their createdAt. */
async function countCreated(
  db: Db,
  collection: string,
  since: Date,
): Promise<HourCount[]> {
  return (await db
    .collection(collection)
    .aggregate([
      { $match: { createdAt: { $gte: since } } },
      {
        $group: {
          _id: {
            $dateToString: {
              format: "%Y-%m-%dT%H:00:00",
              date: "$createdAt",
            },
          },
          count: { $sum: 1 },
        },
      },
      { $sort: { _id: 1 } },
    ])
    .toArray()) as unknown as HourCount[];
}

/** Images generated per hour (Prism requests for lupos). */
async function countGeneratedImages(
  prismDb: Db,
  since: Date,
): Promise<HourCount[]> {
  return (await prismDb
    .collection(COLLECTIONS.requests)
    .aggregate([
      {
        $match: {
          project: "lupos",
          "modalities.imageOut": true,
          success: true,
          timestamp: { $gte: since.toISOString() },
        },
      },
      {
        $group: {
          _id: {
            $dateToString: {
              format: "%Y-%m-%dT%H:00:00",
              date: { $dateFromString: { dateString: "$timestamp" } },
            },
          },
          count: { $sum: 1 },
        },
      },
      { $sort: { _id: 1 } },
    ])
    .toArray()) as unknown as HourCount[];
}

interface ActivityRows {
  replies: HourReplies[];
  transcriptions: HourCount[];
  imageCaptions: HourCount[];
  imageGenerations: HourCount[];
}

const countsByHour = (rows: HourCount[]) =>
  new Map<string, number>(rows.map((r) => [r._id, r.count]));

/** One entry per hour, quiet hours included, and the day's totals. */
function buildTimeline(hourStarts: Date[], rows: ActivityRows) {
  const hours = hourStarts.map(
    (hourStart) => hourStart.toISOString().slice(0, 13) + ":00:00",
  );

  const messageMap = countsByHour(rows.replies);
  const transcriptionMap = countsByHour(rows.transcriptions);
  const imageCaptionMap = countsByHour(rows.imageCaptions);
  const imageGenMap = countsByHour(rows.imageGenerations);

  const accountsByHour = new Map<string, string[]>(
    rows.replies.map((r) => [r._id, r.uniqueUserIds.filter(Boolean)]),
  );
  const accountsAt = (hour: string) => accountsByHour.get(hour) ?? [];

  const timeline = hours.map((hour: string) => ({
    hour,
    messages: messageMap.get(hour) || 0,
    transcriptions: transcriptionMap.get(hour) || 0,
    imageCaptions: imageCaptionMap.get(hour) || 0,
    imageGenerations: imageGenMap.get(hour) || 0,
    uniqueUsers: accountsAt(hour).length,
    total:
      (messageMap.get(hour) || 0) +
      (transcriptionMap.get(hour) || 0) +
      (imageCaptionMap.get(hour) || 0) +
      (imageGenMap.get(hour) || 0),
  }));

  const totals = {
    messages: timeline.reduce((sum, h) => sum + h.messages, 0),
    transcriptions: timeline.reduce((sum, h) => sum + h.transcriptions, 0),
    imageCaptions: timeline.reduce((sum, h) => sum + h.imageCaptions, 0),
    imageGenerations: timeline.reduce((sum, h) => sum + h.imageGenerations, 0),
    uniqueUsers: new Set(hours.flatMap(accountsAt)).size,
    total: timeline.reduce((sum, h) => sum + h.total, 0),
  };

  return { timeline, totals };
}

// ─── GET /bot/activity ────────────────────────────────────────────
// Returns hourly activity metrics for the last 24 clock hours, the
// running one included. Aggregates: messages replied, image generations,
// image captions, transcriptions, unique users (Discord accounts Lupos
// replied to), and total interactions — bucketed by hour.
export const botActivity = asyncHandler(async (req: Request, res: Response) => {
  try {
    const MongoService = (await import("#root/services/MongoService.ts"))
      .default;
    const localMongo = MongoService.getClient("local");
    if (!localMongo) {
      return res.status(500).json({ error: "Database not initialized" });
    }

    const db = localMongo.db("lupos");
    const prismDb = localMongo.db("prism");
    const hourStarts = lastDayHours(new Date());
    const [since] = hourStarts;

    const replies = await readReplies(db, since);
    const transcriptions = await countCreated(db, "AudioTranscriptions", since);
    const imageCaptions = await countCreated(db, "ImageCaptions", since);
    const imageGenerations = await countGeneratedImages(prismDb, since);

    res.json(
      buildTimeline(hourStarts, {
        replies,
        transcriptions,
        imageCaptions,
        imageGenerations,
      }),
    );
  } catch (error: unknown) {
    console.error(
      "[bot/activity] Error:",
      (error as Error).message,
      (error as Error).stack,
    );
    res.status(500).json({
      error: "Failed to fetch activity metrics",
      detail: (error as Error).message,
    });
  }
});
