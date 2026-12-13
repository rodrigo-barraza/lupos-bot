// ============================================================
// ReactionOnlyReply — when a reaction is his whole answer
// ============================================================
// "GJ lupos", "thanks", a troll ping: a person would answer with a look,
// not a sentence. The agent reacts (react_to_discord_message) and replies
// exactly [[pass]]; nothing is posted. Someone addressed him, though, so
// the answer has to be seen: the reaction must really be on the message.
// When it isn't (the tool failed, was rate-limited, or reacted elsewhere),
// he reacts 👍 himself, and if even that fails he says it in one emoji.
// ============================================================

import type { Message } from "discord.js";

/** The look he falls back on when his own reaction never landed. */
export const FALLBACK_REACTION = "👍";

export type ReactionOnlyOutcome =
  | "reacted"
  | "fallback-reaction"
  | "fallback-text";

/** Whether Lupos's own reaction is on the message, as Discord has it now. */
async function hasOwnReaction(message: Message): Promise<boolean> {
  try {
    const fresh = await message.channel.messages.fetch({
      message: message.id,
      force: true,
    });
    return fresh.reactions.cache.some((reaction) => reaction.me);
  } catch {
    // Not fetchable (a right-click ask was never posted): his tool could
    // not have reacted to it either.
    return false;
  }
}

/** Make sure a reaction-only answer is visible on the message. */
export async function confirmReactionOnly(
  message: Message,
): Promise<ReactionOnlyOutcome> {
  if (await hasOwnReaction(message)) return "reacted";
  try {
    await message.react(FALLBACK_REACTION);
    return "fallback-reaction";
  } catch {
    await message.reply({
      content: FALLBACK_REACTION,
      allowedMentions: { repliedUser: false },
    });
    return "fallback-text";
  }
}
