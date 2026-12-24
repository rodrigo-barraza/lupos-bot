// ============================================================
// Discord error helpers — shared by DiscordUtilityService and
// the discord/ modules split out of it (MessageArchive,
// ChannelAnalytics). Extracted from DiscordUtilityService.ts.
// ============================================================

import { DiscordAPIError } from "discord.js";

/**
 * Discord's own refusal: what was asked for certainly did not happen. Its
 * class is asked for because an aborted request has a numeric code too.
 */
export const isRefusal = (err: unknown): boolean =>
  err instanceof DiscordAPIError && typeof err.code === "number";

/** Extract a human-readable message from an unknown thrown value. */
export const errorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

/** Extract a stack trace from an unknown thrown value. */
export const errorStack = (err: unknown): string | undefined =>
  err instanceof Error ? err.stack : undefined;
