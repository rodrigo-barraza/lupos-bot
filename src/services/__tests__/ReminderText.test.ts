// When a reminder may be due, and what its post says.

import { describe, it, expect } from "vitest";
import { REQUESTER_ID } from "#root/services/__tests__/support/fakeDiscord.ts";
import {
  formatReminderMessage,
  readDueAt,
} from "#root/services/ReminderText.ts";

const NOW = Date.parse("2026-09-22T12:00:00Z");
const MINUTE = 60_000;
const FRIEND_ID = "300000000000000003";

describe("readDueAt", () => {
  const status = (body: Record<string, unknown>) => {
    try {
      readDueAt(body, NOW);
      return 200;
    } catch (error: unknown) {
      return (error as { status: number }).status;
    }
  };

  it("turns delayMinutes into a due time", () => {
    expect(readDueAt({ delayMinutes: 90 }, NOW).toISOString()).toBe(
      "2026-09-22T13:30:00.000Z",
    );
    expect(readDueAt({ delayMinutes: "1" }, NOW).getTime()).toBe(NOW + MINUTE);
    expect(readDueAt({ delayMinutes: 43_200 }, NOW).getTime()).toBe(
      NOW + 30 * 24 * 60 * MINUTE,
    );
  });

  it("accepts an ISO dueAt with an offset, 1 minute to 30 days ahead", () => {
    expect(
      readDueAt({ dueAt: "2026-09-22T10:00:00-07:00" }, NOW).toISOString(),
    ).toBe("2026-09-22T17:00:00.000Z");
    expect(status({ dueAt: "2026-09-22T12:01:00Z" })).toBe(200);
    expect(status({ dueAt: "2026-10-22T12:00:00Z" })).toBe(200);
  });

  it.each([
    [{}, "neither"],
    [{ delayMinutes: 5, dueAt: "2026-09-22T13:00:00Z" }, "both"],
    [{ delayMinutes: 0 }, "too soon"],
    [{ delayMinutes: 43_201 }, "too far"],
    [{ delayMinutes: "soon" }, "not a number"],
    [{ dueAt: "2026-09-22T12:00:30Z" }, "under a minute"],
    [{ dueAt: "2026-10-22T12:00:01Z" }, "over 30 days"],
    [{ dueAt: "2026-09-22T11:00:00Z" }, "in the past"],
    [{ dueAt: "2026-09-22T14:00:00" }, "no offset (would mean Pacific)"],
    [{ dueAt: "tomorrow at noon" }, "not ISO"],
  ])("rejects %o (%s) with a 400", (body) => {
    expect(status(body)).toBe(400);
  });
});

describe("formatReminderMessage", () => {
  const reminder = {
    userId: REQUESTER_ID,
    text: "stretch",
    dueAt: new Date(NOW),
  };

  it("pings the requester with the text", () => {
    expect(formatReminderMessage(reminder, NOW + 30_000)).toBe(
      `⏰ <@${REQUESTER_ID}> stretch`,
    );
  });

  it("says when it is late, with a relative Discord timestamp", () => {
    const message = formatReminderMessage(reminder, NOW + 3 * 60 * MINUTE);
    expect(message.startsWith(`⏰ <@${REQUESTER_ID}> stretch\n`)).toBe(true);
    expect(message).toContain(`late — it was due <t:${NOW / 1000}:R>`);
  });

  it("pings the named member and signs it with the requester", () => {
    const forFriend = { ...reminder, targetUserId: FRIEND_ID };
    expect(formatReminderMessage(forFriend, NOW)).toBe(
      `⏰ <@${FRIEND_ID}> stretch\n-# Reminder from <@${REQUESTER_ID}>`,
    );
    expect(
      formatReminderMessage(forFriend, NOW + 3 * 60 * MINUTE).split("\n"),
    ).toEqual([
      `⏰ <@${FRIEND_ID}> stretch`,
      `-# Reminder from <@${REQUESTER_ID}>`,
      `-# Sorry, this is late — it was due <t:${NOW / 1000}:R>.`,
    ]);
  });
});
