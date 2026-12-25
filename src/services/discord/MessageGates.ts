// ============================================================
// MessageGates: what may keep a message from an answer
// ============================================================
// The message pipeline (IncomingMessages) asks each gate in its order.
// ============================================================

import type { Message } from "discord.js";

import { EXPLOSION_GIFS } from "#root/constants.ts";
import BotSettingsService from "#root/services/BotSettingsService.ts";
import CensorService from "#root/services/CensorService.ts";
import {
  agentTurnRateLimiter,
  RATE_LIMITED_REACTION,
} from "#root/services/discord/AgentTurnRateLimiter.ts";
import { withLentContent } from "#root/services/discord/LentMessages.ts";
import { NO_PING } from "#root/services/discord/ReplyDelivery.ts";

/**
 * Check if a message or its replied-to message contains flagged words.
 * If flagged, sends a reply and returns true; otherwise returns false.

 */
export async function rejectIfFlaggedContent(message: Message) {
  const FLAGGED_REPLY = "beep boop, no slurs, ya dumbass";

  // Check direct message content
  if (
    (message as Message).content &&
    CensorService.containsFlaggedWords((message as Message).content)
  ) {
    console.log(
      `⛔ [DiscordService] Message contains flagged words, ignoring.`,
    );
    try {
      await message.reply({ content: FLAGGED_REPLY, ...NO_PING });
    } catch (error: unknown) {
      console.log("Error sending flagged words response:", error);
    }
    return true;
  }

  // Check replied-to message content
  if (message.reference && (message.reference.messageId as string)) {
    try {
      const repliedMessage = withLentContent(
        await (message as Message).channel.messages.fetch(
          message.reference.messageId as string,
        ),
      );
      if (
        repliedMessage.content &&
        CensorService.containsFlaggedWords(repliedMessage.content)
      ) {
        console.log(
          `⛔ [DiscordService] Replied message contains flagged words, ignoring.`,
        );
        try {
          await message.reply({ content: FLAGGED_REPLY, ...NO_PING });
        } catch (error: unknown) {
          console.log("Error sending flagged words response:", error);
        }
        return true;
      }
    } catch (error: unknown) {
      console.log("Error fetching replied message:", error);
    }
  }

  return false;
}

/**
 * Send a self-destructing maintenance mode countdown message.
 * Randomly selects an explosion GIF and counts down from 10s before deleting.

 */
export async function sendMaintenanceCountdown(message: Message) {
  let secondsRemaining = 10;
  const randomExplosionGif =
    EXPLOSION_GIFS[Math.floor(Math.random() * EXPLOSION_GIFS.length)];

  try {
    const sentMessage = await message.reply({
      content: `I AM CURRENTLY UNDER MAINTENANCE, TRY AGAIN LATER.\nMESSAGE SELF DESTRUCTING IN ${secondsRemaining} SECONDS`,
      ...NO_PING,
    });

    const interval = setInterval(async () => {
      secondsRemaining--;
      try {
        if (secondsRemaining <= 0) {
          clearInterval(interval);
          await sentMessage.delete();
        } else if (secondsRemaining < 3) {
          await sentMessage.edit(randomExplosionGif);
        } else {
          await sentMessage.edit(
            `I AM CURRENTLY UNDER MAINTENANCE, TRY AGAIN LATER.\nMESSAGE SELF DESTRUCTING IN ${secondsRemaining} SECONDS`,
          );
        }
      } catch (error: unknown) {
        console.error(error);
        clearInterval(interval);
      }
    }, 1000);
  } catch (error: unknown) {
    console.error(error);
  }
}

/** Whether the author is on an ignore list or holds an ignored role. */
export function isIgnoredAuthor(message: Message) {
  if (BotSettingsService.get("USER_IDS_IGNORE").includes(message.author.id)) {
    return true;
  }
  const member = (message as Message).member;
  return Boolean(
    member?.roles.cache.some((role: import("discord.js").Role) =>
      BotSettingsService.get("ROLES_IDS_IGNORE").includes(role.id),
    ),
  );
}

/**
 * Take a turn from the author's agent-turn allowance. Over the limit the
 * message gets one hourglass reaction instead of a reply.
 */
export async function admitAgentTurn(message: Message) {
  const verdict = agentTurnRateLimiter.consume(message.author.id);
  if (!verdict) return true;
  console.log(
    `⏳ [processMessage] ${message.author.username} hit the ${verdict} agent-turn limit — reacting instead of replying.`,
  );
  try {
    await message.react(RATE_LIMITED_REACTION);
  } catch (error: unknown) {
    console.warn(
      `⚠️ [processMessage] Could not add the rate-limit reaction: ${(error as Error).message}`,
    );
  }
  return false;
}
