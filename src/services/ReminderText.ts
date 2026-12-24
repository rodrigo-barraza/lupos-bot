// ============================================================
// ReminderText — when a reminder is due, and what its post says
// ============================================================

import { ActionError } from "#root/services/discord/AgentActionGuards.ts";
import type { ActionBody } from "#root/services/discord/AgentActionGuards.ts";
import {
  REMINDER_DELAY_MINUTES_MAX,
  REMINDER_DELAY_MINUTES_MIN,
  REMINDER_LATE_AFTER_MS,
} from "#root/constants/DiscordActionConstants.ts";
import type { ReminderDocument } from "#root/services/RemindersService.ts";

const MINUTE_MS = 60_000;
const MAX_AHEAD_MS = REMINDER_DELAY_MINUTES_MAX * MINUTE_MS;
/** ISO 8601 date-time WITH an offset — the bot runs in America/Los_Angeles,
 * so an offset-less time would silently mean Pacific. */
const ISO_WITH_OFFSET =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;

function isPresent(value: unknown): boolean {
  return value !== undefined && value !== null && value !== "";
}

/** `delayMinutes` (1–43200) OR `dueAt` (ISO 8601, 1 min–30 days ahead). */
export function readDueAt(body: ActionBody, nowMs: number): Date {
  const hasDelay = isPresent(body.delayMinutes);
  const hasDueAt = isPresent(body.dueAt);
  if (hasDelay && hasDueAt) {
    throw new ActionError(400, "Give either delayMinutes or dueAt, not both.");
  }
  if (!hasDelay && !hasDueAt) {
    throw new ActionError(
      400,
      `Give delayMinutes (${REMINDER_DELAY_MINUTES_MIN}–${REMINDER_DELAY_MINUTES_MAX}) or dueAt (an ISO 8601 time 1 minute to 30 days ahead).`,
    );
  }

  if (hasDelay) {
    const minutes =
      typeof body.delayMinutes === "number" ||
      typeof body.delayMinutes === "string"
        ? Number(body.delayMinutes)
        : NaN;
    if (
      !Number.isFinite(minutes) ||
      minutes < REMINDER_DELAY_MINUTES_MIN ||
      minutes > REMINDER_DELAY_MINUTES_MAX
    ) {
      throw new ActionError(
        400,
        `delayMinutes must be between ${REMINDER_DELAY_MINUTES_MIN} and ${REMINDER_DELAY_MINUTES_MAX} (30 days).`,
      );
    }
    return new Date(nowMs + Math.round(minutes * MINUTE_MS));
  }

  const raw = body.dueAt;
  const dueAtMs =
    typeof raw === "string" && ISO_WITH_OFFSET.test(raw.trim())
      ? Date.parse(raw.trim())
      : NaN;
  if (Number.isNaN(dueAtMs)) {
    throw new ActionError(
      400,
      "dueAt must be an ISO 8601 time with a timezone offset, e.g. 2026-09-23T17:00:00Z or 2026-09-23T10:00:00-07:00.",
    );
  }
  const aheadMs = dueAtMs - nowMs;
  if (aheadMs < MINUTE_MS) {
    throw new ActionError(
      400,
      `dueAt must be at least 1 minute from now (now is ${new Date(nowMs).toISOString()}).`,
    );
  }
  if (aheadMs > MAX_AHEAD_MS) {
    throw new ActionError(400, "dueAt can be at most 30 days from now.");
  }
  return new Date(dueAtMs);
}

/** Whom the reminder pings: the named member, else the requester. */
export function pingedUserId(
  reminder: Pick<ReminderDocument, "userId" | "targetUserId">,
): string {
  return reminder.targetUserId ?? reminder.userId;
}

/**
 * `⏰ <@user> text` — signed with the requester when it pings someone
 * else, and with a late note when it went out well after its time (the
 * bot was down, or Discord was failing). Only the pinged user is in
 * `allowedMentions`, so the signature names the requester silently.
 */
export function formatReminderMessage(
  reminder: Pick<
    ReminderDocument,
    "userId" | "targetUserId" | "text" | "dueAt"
  >,
  nowMs: number,
): string {
  const lines = [`⏰ <@${pingedUserId(reminder)}> ${reminder.text}`];
  if (reminder.targetUserId) {
    lines.push(`-# Reminder from <@${reminder.userId}>`);
  }
  if (nowMs - reminder.dueAt.getTime() > REMINDER_LATE_AFTER_MS) {
    const dueUnixSeconds = Math.floor(reminder.dueAt.getTime() / 1000);
    lines.push(`-# Sorry, this is late — it was due <t:${dueUnixSeconds}:R>.`);
  }
  return lines.join("\n");
}
