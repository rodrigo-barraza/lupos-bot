/**
 * Posting for the button games. A reply to a click fails for reasons a game
 * must survive: the click's token lives fifteen minutes, its first answer
 * is due within three seconds, and its message may be gone.
 */

import type {
  ButtonInteraction,
  InteractionReplyOptions,
  InteractionUpdateOptions,
  Message,
  MessageCreateOptions,
} from "discord.js";
import utilities from "#root/utilities.ts";

/** A game message: content that fits both a follow-up and a channel. */
export type GameMessage = Pick<
  MessageCreateOptions & InteractionReplyOptions,
  "content" | "components" | "allowedMentions"
>;

/** Posts a game's next message, or returns null when that is impossible. */
export type PostMessage = (message: GameMessage) => Promise<Message | null>;

function warnUnposted(error: unknown) {
  console.warn("[games] Could not post:", utilities.errorMessage(error));
  return null;
}

/** Posts straight to a channel. Never throws. */
export async function postInChannel(
  channel: unknown,
  message: GameMessage,
): Promise<Message | null> {
  const target = channel as {
    send?: (message: GameMessage) => Promise<Message>;
  } | null;
  try {
    return (await target?.send?.(message)) ?? null;
  } catch (error: unknown) {
    return warnUnposted(error);
  }
}

/**
 * Posts as a follow-up to the click or, when that fails, straight to its
 * channel. Never throws.
 */
export async function postGameMessage(
  buttonInteraction: ButtonInteraction,
  message: GameMessage,
): Promise<Message | null> {
  try {
    return await buttonInteraction.followUp(message);
  } catch (error: unknown) {
    warnUnposted(error);
    return postInChannel(buttonInteraction.channel, message);
  }
}

/** Answers the clicker alone. Never throws. */
export async function replyPrivately(
  buttonInteraction: ButtonInteraction,
  content: string,
) {
  const reply: InteractionReplyOptions = { content, ephemeral: true };
  const answered = buttonInteraction.deferred || buttonInteraction.replied;
  await (
    answered
      ? buttonInteraction.followUp(reply)
      : buttonInteraction.reply(reply)
  ).catch(warnUnposted);
}

/**
 * Answers a click by changing the message it was made on, through the
 * channel when the click can no longer be answered. Never throws.
 */
export async function updateClicked(
  buttonInteraction: ButtonInteraction,
  message: Pick<InteractionUpdateOptions, "content" | "components">,
) {
  await buttonInteraction
    .update(message)
    .catch(() => buttonInteraction.message.edit(message))
    .catch(warnUnposted);
}
