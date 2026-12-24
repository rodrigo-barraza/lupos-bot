// ============================================================
// MessageStats — what the archive says about who writes, and when
// ============================================================
// The queries and sums behind /leaderboard, /heatmap and /mentions and
// their GET /guild/* counterparts, so a command and its route give the
// same numbers. Each statistic reads the matching messages once.
// ============================================================

import type { Collection, Document } from "mongodb";
import type { ResolvedPeriod } from "#root/commands/utility/commandUtils.ts";
import { WRITTEN_BY_PEOPLE } from "#root/constants/QueryFilters.ts";
import { countUnmarkedMessages } from "#root/services/discord/DeletedThreads.ts";
import { TIMEZONE } from "#root/utilities/TemporalHelpers.ts";

const MILLISECONDS_PER_HOUR = 60 * 60 * 1000;

type Match = Record<string, unknown>;

export const DAYS = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
];

/** A half-hour block of the day (0–47) as the time it starts, "8:30 PM". */
export function formatTimeBlock(block: number): string {
  const hour = Math.floor(block / 2);
  const minute = block % 2 === 0 ? "00" : "30";
  return `${hour % 12 || 12}:${minute} ${hour >= 12 ? "PM" : "AM"}`;
}

/** "1 message", "2 messages" */
export function countMessages(count: number): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? "message" : "messages"}`;
}

/** "Dec 23, 2018 to today": a period that ends now, on Pacific days. */
export function formatSince(start: Date): string {
  const day = start.toLocaleDateString("en-US", {
    dateStyle: "medium",
    timeZone: TIMEZONE,
  });
  return `${day} to today`;
}

/** Messages in the archive that are not deleted, from counts Mongo keeps. */
export async function countArchivedMessages(
  messages: Collection<Document>,
): Promise<number> {
  const [archived, deleted, unmarked] = await Promise.all([
    messages.estimatedDocumentCount(),
    messages.countDocuments({ isDeleted: true }),
    countUnmarkedMessages(),
  ]).catch(() => [0, 0, 0]);
  return Math.max(0, archived - deleted - unmarked);
}

/** The value on the newest message of a group, whatever index was read. */
function newest(output: string) {
  return { $top: { sortBy: { createdTimestamp: -1 }, output } };
}

// ─── Messages per author ────────────────────────────────────────

export interface AuthorCount {
  _id: string;
  username: string;
  count: number;
}

/** Messages per person under `match`, bots left out, most first. */
export async function countByAuthor(
  messages: Collection<Document>,
  match: Match,
): Promise<AuthorCount[]> {
  return (await messages
    .aggregate([
      { $match: { ...match, ...WRITTEN_BY_PEOPLE } },
      {
        $group: {
          _id: "$author.id",
          username: newest("$author.username"),
          count: { $sum: 1 },
        },
      },
      { $sort: { count: -1, _id: 1 } },
    ])
    .toArray()) as unknown as AuthorCount[];
}

/** How much these people wrote, in all and on average. */
export function summariseAuthors(people: AuthorCount[]) {
  const total = people.reduce((sum, { count }) => sum + count, 0);
  return { total, average: people.length > 0 ? total / people.length : 0 };
}

/**
 * Who mentioned `userId`, most first. A reply that pinged them counts:
 * Discord lists it among the message's mentions. Their own messages and
 * bots do not.
 */
export async function countMentioners(
  messages: Collection<Document>,
  match: Match,
  userId: string,
) {
  const mentioners = await countByAuthor(messages, {
    ...match,
    "mentions.users": { $elemMatch: { id: userId } },
    "author.id": { $ne: userId },
  });
  const { total, average } = summariseAuthors(mentioners);
  return {
    mentioners,
    totalMentions: total,
    averagePerMentioner: average,
  };
}

// ─── One member's activity ──────────────────────────────────────

/** A member's messages in one half hour of one weekday of one month. */
export interface ActivityCell {
  year: number;
  month: number;
  /** 0 (Monday) … 6 (Sunday), as in DAYS. */
  day: number;
  /** 0 … 47, see formatTimeBlock. */
  block: number;
  count: number;
  firstTimestamp: number;
}

/**
 * What the member `match` names wrote, by half hour and month. A bot may be
 * named, as in the word cloud: whom to look at is the caller's choice.
 */
export async function readActivity(
  messages: Collection<Document>,
  match: Match,
): Promise<ActivityCell[]> {
  const at = {
    date: { $toDate: "$createdTimestamp" },
    timezone: TIMEZONE,
  };
  return (await messages
    .aggregate([
      { $match: match },
      {
        $group: {
          _id: {
            year: { $year: at },
            month: { $month: at },
            // $dayOfWeek is 1 (Sunday) … 7 (Saturday)
            day: { $mod: [{ $add: [{ $dayOfWeek: at }, 5] }, 7] },
            block: {
              $add: [
                { $multiply: [{ $hour: at }, 2] },
                { $cond: [{ $gte: [{ $minute: at }, 30] }, 1, 0] },
              ],
            },
          },
          count: { $sum: 1 },
          firstTimestamp: { $min: "$createdTimestamp" },
        },
      },
      {
        $project: {
          _id: 0,
          year: "$_id.year",
          month: "$_id.month",
          day: "$_id.day",
          block: "$_id.block",
          count: 1,
          firstTimestamp: 1,
        },
      },
    ])
    .toArray()) as unknown as ActivityCell[];
}

/** Sums `cells` that share a key, in the order the keys first appear. */
function sumCells<Key extends object>(
  cells: ActivityCell[],
  keyOf: (cell: ActivityCell) => Key,
): (Key & { count: number })[] {
  const sums = new Map<string, Key & { count: number }>();
  for (const cell of cells) {
    const key = keyOf(cell);
    const id = JSON.stringify(key);
    const sum = sums.get(id) ?? { ...key, count: 0 };
    sum.count += cell.count;
    sums.set(id, sum);
  }
  return [...sums.values()];
}

/** Index and value of the largest entry (the first one on a tie). */
function largest(counts: number[]): { index: number; count: number } {
  const count = Math.max(...counts);
  return { index: counts.indexOf(count), count };
}

/** The largest cell of a grid (the first one on a tie). */
export function gridPeak(grid: number[][]) {
  const { index, count } = largest(grid.flat());
  const columns = grid[0].length;
  return { row: Math.floor(index / columns), column: index % columns, count };
}

export function summariseActivity(cells: ActivityCell[]) {
  const hourlyMessages = sumCells(cells, ({ day, block }) => ({ day, block }));
  const monthlyMessages = sumCells(cells, ({ year, month }) => ({
    year,
    month,
  }));

  const heatmapData = DAYS.map(() => Array<number>(48).fill(0));
  for (const { day, block, count } of hourlyMessages) {
    heatmapData[day][block] = count;
  }
  const dayCounts = heatmapData.map((blocks) =>
    blocks.reduce((sum, count) => sum + count, 0),
  );
  const blockCounts = heatmapData[0].map((_, block) =>
    heatmapData.reduce((sum, blocks) => sum + blocks[block], 0),
  );
  const peak = gridPeak(heatmapData);

  return {
    totalMessages: dayCounts.reduce((sum, count) => sum + count, 0),
    firstTimestamp: cells.reduce(
      (first, cell) => Math.min(first, cell.firstTimestamp),
      Infinity,
    ),
    hourlyMessages,
    monthlyMessages,
    /** 7 days × 48 half hours. */
    heatmapData,
    peak: {
      day: peak.row,
      block: peak.column,
      count: peak.count,
    },
    mostActiveDay: largest(dayCounts),
    /** Up to three half hours, never one without a message. */
    mostActiveBlocks: blockCounts
      .map((count, block) => ({ block, count }))
      .filter(({ count }) => count > 0)
      .sort((first, second) => second.count - first.count)
      .slice(0, 3),
  };
}

/**
 * How many hours a member's hourly average is taken over. A chosen period
 * counts whole. Over the server's lifetime it starts when they joined —
 * or at their first message, if that is earlier (they left and came back)
 * or the join date is unknown.
 */
export function averagedHours(
  period: ResolvedPeriod,
  joinedTimestamp: number | null | undefined,
  firstTimestamp: number,
  now = Date.now(),
): number {
  const presentSince = Math.min(joinedTimestamp ?? Infinity, firstTimestamp);
  const start =
    period.isLifetime && Number.isFinite(presentSince)
      ? Math.max(period.unixStartDate, presentSince)
      : period.unixStartDate;
  return Math.max(1, (now - start) / MILLISECONDS_PER_HOUR);
}

// ─── Channels ───────────────────────────────────────────────────

export interface ChannelCount {
  _id: string;
  channelName: string | null;
  messageCount: number;
  uniqueUsers: number;
  topUser: { id: string; name: string | null; count: number };
}

/** Messages, people and the most active person per channel, most first. */
export async function countByChannel(
  messages: Collection<Document>,
  match: Match,
): Promise<ChannelCount[]> {
  return (await messages
    .aggregate([
      { $match: { ...match, ...WRITTEN_BY_PEOPLE } },
      {
        $group: {
          _id: { channelId: "$channelId", userId: "$author.id" },
          name: newest("$author.username"),
          channelName: newest("$channel.name"),
          lastTimestamp: { $max: "$createdTimestamp" },
          count: { $sum: 1 },
        },
      },
      {
        $group: {
          _id: "$_id.channelId",
          messageCount: { $sum: "$count" },
          uniqueUsers: { $sum: 1 },
          channelName: {
            $top: { sortBy: { lastTimestamp: -1 }, output: "$channelName" },
          },
          topUser: {
            $top: {
              sortBy: { count: -1, "_id.userId": 1 },
              output: { id: "$_id.userId", name: "$name", count: "$count" },
            },
          },
        },
      },
      { $sort: { messageCount: -1, _id: 1 } },
    ])
    .toArray()) as unknown as ChannelCount[];
}
