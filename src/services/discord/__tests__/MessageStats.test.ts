// ============================================================
// MessageStats.test.ts — the sums, and what the queries ask for
// ============================================================
// The pipelines are read, not run: what matters here is which messages
// they match and that each statistic is one pass over them.
// ============================================================

import { describe, expect, it } from "vitest";
import type { Collection, Document } from "mongodb";
import type { ResolvedPeriod } from "#root/commands/utility/commandUtils.ts";
import {
  averagedHours,
  countByAuthor,
  countByChannel,
  countMentioners,
  countMessages,
  formatTimeBlock,
  readActivity,
  summariseActivity,
  summariseAuthors,
} from "../MessageStats.ts";
import type { ActivityCell } from "../MessageStats.ts";

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 5, 15);

function recorder(rows: Document[] = []) {
  const pipelines: Document[][] = [];
  const messages = {
    aggregate(pipeline: Document[]) {
      pipelines.push(pipeline);
      return { toArray: async () => rows };
    },
  } as unknown as Collection<Document>;
  return { messages, pipelines };
}

function cell(overrides: Partial<ActivityCell>): ActivityCell {
  return {
    year: 2026,
    month: 1,
    day: 0,
    block: 0,
    count: 1,
    firstTimestamp: NOW,
    ...overrides,
  };
}

describe("the queries", () => {
  const match = { guildId: "1" };
  const people = { "author.bot": { $in: [false, null] } };

  it.each([
    ["authors", countByAuthor, match],
    ["activity", readActivity, { ...match, ...people }],
    ["channels", countByChannel, { ...match, ...people }],
  ] as const)(
    "%s: one pass over the messages",
    async (_name, read, matched) => {
      const { messages, pipelines } = recorder();
      await read(messages, match);
      expect(pipelines).toHaveLength(1);
      expect(pipelines[0][0]).toEqual({ $match: matched });
      expect(JSON.stringify(pipelines)).not.toMatch(
        /\$facet|\$push|\$addToSet/,
      );
    },
  );

  it("the mentioned member's own messages are neither ranked nor in the total", async () => {
    const { messages, pipelines } = recorder([
      { _id: "2", username: "ana", count: 3, isBot: false },
      { _id: "3", username: "ben", count: 1, isBot: false },
    ]);
    const result = await countMentioners(messages, match, "7");
    expect(pipelines[0][0].$match).toEqual({
      ...match,
      ...people,
      "mentions.users": { $elemMatch: { id: "7" } },
      "author.id": { $ne: "7" },
    });
    expect(result).toMatchObject({ totalMentions: 4, averagePerMentioner: 2 });
  });
});

describe("summariseAuthors", () => {
  it("keeps bots in the total but out of the ranking and the average", () => {
    const summary = summariseAuthors([
      { _id: "9", username: "robot", count: 90, isBot: true },
      { _id: "2", username: "ana", count: 6, isBot: false },
      { _id: "3", username: "ben", count: 4, isBot: false },
    ]);
    expect(summary.totalMessages).toBe(100);
    expect(summary.people.map(({ username }) => username)).toEqual([
      "ana",
      "ben",
    ]);
    expect(summary.averagePerPerson).toBe(5);
  });

  it("has no average without people", () => {
    expect(summariseAuthors([]).averagePerPerson).toBe(0);
  });
});

describe("summariseActivity", () => {
  it("adds the cells up by half hour, by month, by day and in all", () => {
    const activity = summariseActivity([
      cell({ month: 1, day: 2, block: 41, count: 5 }),
      cell({ month: 2, day: 2, block: 41, count: 3, firstTimestamp: NOW - 9 }),
      cell({ month: 2, day: 6, block: 3, count: 4 }),
    ]);
    expect(activity.totalMessages).toBe(12);
    expect(activity.firstTimestamp).toBe(NOW - 9);
    expect(activity.heatmapData[2][41]).toBe(8);
    expect(activity.monthlyMessages).toEqual([
      { year: 2026, month: 1, count: 5 },
      { year: 2026, month: 2, count: 7 },
    ]);
    expect(activity.peak).toEqual({ day: 2, block: 41, count: 8 });
    expect(activity.mostActiveDay).toEqual({ index: 2, count: 8 });
  });

  it("never names a half hour nobody wrote in", () => {
    const { mostActiveBlocks } = summariseActivity([cell({ block: 20 })]);
    expect(mostActiveBlocks).toEqual([{ block: 20, count: 1 }]);
  });
});

describe("averagedHours", () => {
  const lifetime = {
    isLifetime: true,
    unixStartDate: NOW - 1000 * HOUR,
  } as ResolvedPeriod;
  const lastWeek = {
    isLifetime: false,
    unixStartDate: NOW - 168 * HOUR,
  } as ResolvedPeriod;

  it("takes a chosen period whole, however late the first message came", () => {
    expect(averagedHours(lastWeek, NOW - HOUR, NOW - HOUR, NOW)).toBe(168);
  });

  it("starts the lifetime when the member joined", () => {
    expect(averagedHours(lifetime, NOW - 50 * HOUR, NOW - HOUR, NOW)).toBe(50);
  });

  it("uses the first message for someone who came back, or whose join date is unknown", () => {
    const first = NOW - 80 * HOUR;
    expect(averagedHours(lifetime, NOW - 5 * HOUR, first, NOW)).toBe(80);
    expect(averagedHours(lifetime, null, first, NOW)).toBe(80);
  });

  it("covers the server's whole life for a stranger who never wrote", () => {
    expect(averagedHours(lifetime, null, Infinity, NOW)).toBe(1000);
  });
});

describe("the words", () => {
  it("names a half hour by the time it starts", () => {
    expect([0, 1, 24, 41].map(formatTimeBlock)).toEqual([
      "12:00 AM",
      "12:30 AM",
      "12:00 PM",
      "8:30 PM",
    ]);
  });

  it("one message, two messages", () => {
    expect([1, 2].map(countMessages)).toEqual(["1 message", "2 messages"]);
  });
});
