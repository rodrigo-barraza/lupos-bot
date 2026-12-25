import { Collection } from "discord.js";
import type { Client, Message, TextChannel } from "discord.js";

import type { FetchMessagesOptions } from "#root/services/discord/MessageArchive.ts";

/**
 * Read a channel's messages, page after page, up to `limit`. Null when the
 * client does not know the channel.
 */
export async function fetchMessages(
  client: Client,
  channelId: string,
  options: FetchMessagesOptions = {},
) {
  const channel = client.channels.cache.find((ch) => ch.id === channelId) as
    | TextChannel
    | undefined;

  if (!channel) return null;

  const { limit = 10, before, after, around, cache = true } = options;

  let allMessages = new Collection<string, Message>();

  // Metrics tracking
  const _startTime = Date.now();

  // If 'around' is specified, fetch once and return (Discord API behavior)
  if (around) {
    const messages = await channel!.messages.fetch({
      limit: Math.min(100, limit),
      around,
      cache,
    });
    return messages;
  }

  // Determine pagination direction and cursor
  const isAfterMode = after && !before;
  let cursor: string | undefined;

  // Initial fetch
  const initialFetchOptions: FetchMessagesOptions = {
    limit: Math.min(100, limit),
    cache,
  };

  if (before) initialFetchOptions.before = before;
  if (after) initialFetchOptions.after = after;

  let messages = await channel!.messages.fetch(
    initialFetchOptions as import("discord.js").FetchMessagesOptions,
  );
  allMessages = allMessages.concat(messages);

  // Continue fetching if we need more messages
  while (allMessages.size < limit && messages.size !== 0) {
    // Update cursor based on direction
    if (isAfterMode) {
      // When using 'after', get the newest message ID for next fetch
      cursor = messages.first()?.id;
    } else {
      // When using 'before' or default, get the oldest message ID
      cursor = messages.last()?.id;
    }

    if (!cursor) break;

    const additionalMessagesNeeded = limit - allMessages.size;

    const fetchOptions: FetchMessagesOptions = {
      limit: Math.min(100, additionalMessagesNeeded),
      cache,
    };

    // Set the appropriate cursor
    if (isAfterMode) {
      fetchOptions.after = cursor;
    } else {
      fetchOptions.before = cursor;
    }

    messages = await channel!.messages.fetch(
      fetchOptions as import("discord.js").FetchMessagesOptions,
    );

    // Avoid duplicates (Discord API might return overlapping messages)
    const uniqueMessages = messages.filter(
      (message: Message) => !allMessages.has(message.id),
    );
    allMessages = allMessages.concat(uniqueMessages);

    // Break if no new messages were added (to prevent infinite loops)
    if (uniqueMessages.size === 0) break;
  }

  // Trim collection if we fetched more than needed
  if (allMessages.size > limit) {
    const trimmedCollection = new Collection<string, Message>();
    let count = 0;

    // Maintain message order based on fetch direction
    const messageArray: Message[] = Array.from(allMessages.values());
    if (isAfterMode) {
      // For 'after' mode, keep the oldest messages first
      messageArray.reverse();
    }

    for (const message of messageArray) {
      if (count >= limit) break;
      trimmedCollection.set(message.id, message);
      count++;
    }

    return trimmedCollection;
  }

  return allMessages;
}
