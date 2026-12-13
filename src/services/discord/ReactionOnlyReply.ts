// ============================================================
// ReactionOnlyReply — when a reaction is his whole answer
// ============================================================
// "GJ lupos", "thanks", a troll ping: a person would answer with a look,
// not a sentence. The agent reacts (react_to_discord_message) and replies
// exactly [[pass]]; nothing is posted. Someone addressed him, though, so
// the answer has to be seen: the reaction must really be on the message.
// When Discord says it isn't (the tool failed, was rate-limited, or
// reacted elsewhere), he reacts 👍 himself, and if even that fails he says
// it in one emoji. A message deleted meanwhile gets nothing; a check that
// could not be made adds nothing (no second reaction beside his own).
// ============================================================

import { RESTJSONErrorCodes } from "discord.js";
import type { Message } from "discord.js";

import { deliveryTargetOf } from "#root/services/discord/ContextAsk.ts";
import { NO_PING } from "#root/services/discord/ReplyDelivery.ts";

/** The look he falls back on when his own reaction never landed. */
export const FALLBACK_REACTION = "👍";

export type ReactionOnlyOutcome =
  | "reacted"
  | "unverified"
  | "gone"
  | "fallback-reaction"
  | "fallback-text";

function isUnknownMessage(error: unknown): boolean {
  return (
    (error as { code?: unknown })?.code === RESTJSONErrorCodes.UnknownMessage
  );
}

/** Whether Lupos's own reaction is on the message, as Discord has it now. */
async function ownReaction(
  message: Message,
): Promise<"present" | "absent" | "gone" | "unknown"> {
  try {
    const fresh = await message.channel.messages.fetch({
      message: message.id,
      force: true,
    });
    return fresh.reactions.cache.some((reaction) => reaction.me)
      ? "present"
      : "absent";
  } catch (error: unknown) {
    return isUnknownMessage(error) ? "gone" : "unknown";
  }
}

/**
 * Make sure a reaction-only answer is visible on the message (for a
 * right-click ask, on the message that was right-clicked).
 */
export async function confirmReactionOnly(
  asked: Message,
): Promise<ReactionOnlyOutcome> {
  const message = deliveryTargetOf(asked);
  let found = await ownReaction(message);
  // One retry: a read that timed out once usually answers the second time.
  if (found === "unknown") found = await ownReaction(message);
  if (found === "present") return "reacted";
  if (found === "gone") return "gone";
  if (found === "unknown") return "unverified";
  try {
    await message.react(FALLBACK_REACTION);
    return "fallback-reaction";
  } catch (error: unknown) {
    if (isUnknownMessage(error)) return "gone";
    await message.reply({
      content: FALLBACK_REACTION,
      failIfNotExists: true,
      ...NO_PING,
    });
    return "fallback-text";
  }
}
