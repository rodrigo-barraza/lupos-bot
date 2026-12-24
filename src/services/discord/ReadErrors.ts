// ============================================================
// ReadErrors — why Discord did not hand out a message or a channel
// ============================================================
// These answers are final. Anything else, such as a timeout, says nothing
// about the message, and the question is worth asking again.
// ============================================================

import { DiscordAPIError, RESTJSONErrorCodes } from "discord.js";

function hasCode(error: unknown, codes: number[]): boolean {
  return error instanceof DiscordAPIError && codes.includes(Number(error.code));
}

/** The message, or the channel it stood in, does not exist any more. */
export function isGone(error: unknown): boolean {
  const { UnknownMessage, UnknownChannel } = RESTJSONErrorCodes;
  return hasCode(error, [UnknownMessage, UnknownChannel]);
}

/** The bot may not read it. */
export function isClosed(error: unknown): boolean {
  const { MissingAccess, MissingPermissions } = RESTJSONErrorCodes;
  return hasCode(error, [MissingAccess, MissingPermissions]);
}
