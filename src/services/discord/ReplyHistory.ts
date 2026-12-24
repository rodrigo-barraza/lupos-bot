// ============================================================
// ReplyHistory — the messages an answer is written from
// ============================================================
// Fetched when a message is accepted and brought up to date when its turn
// starts, which may be a minute later. Oldest first, the message being
// answered always last.
// ============================================================

import { Collection } from "discord.js";
import type { Client, Message } from "discord.js";

import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import { isSnowflakeAfter } from "#root/services/discord/ChannelSessionCache.ts";
import DiscordState from "#root/services/discord/DiscordState.ts";
import type { QueuedMessageData } from "#root/services/discord/DiscordState.ts";
import {
  isAdditiveEditRequest,
  mightBeImageRequest,
} from "#root/services/discord/ImageIntent.ts";

/** The most messages an answer reads, and the most Discord gives at once. */
const HISTORY_LIMIT = 100;
/**
 * A drawing of people looks further back, for whoever it names and for who
 * talks the most: five requests, one after another.
 */
const PEOPLE_HISTORY_LIMIT = 500;

function historyLimitFor({ content, reference }: Message): number {
  const mayDrawPeople =
    mightBeImageRequest(content) ||
    (!!reference && isAdditiveEditRequest(content));
  return mayDrawPeople ? PEOPLE_HISTORY_LIMIT : HISTORY_LIMIT;
}

/** The channel's messages this process already holds, oldest first. */
function heldMessages(message: Message): Message[] {
  const held = [...(message.channel?.messages?.cache?.values() ?? [])];
  return held.sort((a, b) => (isSnowflakeAfter(a.id, b.id) ? 1 : -1));
}

/** What this process holds of the messages before this one, and it. */
export function heldHistory(message: Message): Collection<string, Message> {
  const held = heldMessages(message)
    .filter(({ id }) => isSnowflakeAfter(message.id, id))
    .map((one): [string, Message] => [one.id, one]);
  return new Collection([...held, [message.id, message]]);
}

/**
 * The messages before this one, and it. When Discord will not give them,
 * those already in memory do: a short view beats no answer.
 */
export async function historyFor(
  client: Client,
  message: Message,
): Promise<Collection<string, Message>> {
  try {
    const fetched = await DiscordUtilityService.fetchMessages(
      client,
      message.channel.id,
      { limit: historyLimitFor(message), before: message.id },
    );
    const history = fetched?.reverse();
    if (history) return history.set(message.id, message);
  } catch (error: unknown) {
    console.warn(
      `⚠️ [ReplyHistory] Could not fetch the messages before ${message.id}: ${(error as Error).message}`,
    );
  }
  return heldHistory(message);
}

/**
 * Bring a queued turn's history up to date as it starts: messages deleted
 * while it waited go, and what he posted meanwhile joins, so he knows what
 * he just said. The message being answered stays last.
 */
export function catchUp({ message, recentMessages }: QueuedMessageData): void {
  for (const id of [...recentMessages.keys()]) {
    if (id !== message.id && DiscordState.isMessageCancelled(id)) {
      recentMessages.delete(id);
    }
  }
  const botId = message.client?.user?.id;
  const posted = heldMessages(message).filter(
    ({ id, author }) =>
      author?.id === botId &&
      isSnowflakeAfter(id, message.id) &&
      !DiscordState.isMessageCancelled(id),
  );
  if (!posted.length) return;
  recentMessages.delete(message.id);
  for (const own of posted) recentMessages.set(own.id, own);
  recentMessages.set(message.id, message);
}
