// ============================================================
// ReactionHighlights — Reaction-Based Highlight System
// ============================================================
// When a message accumulates enough unique reactors, it gets
// posted (or updated) as an embed in the #highlights channel —
// if it may be repeated outside the channel it was written in.
// A card follows its message: reactions taken back, and the
// deletion of what it shows or quotes. HighlightBoard does the
// work; this module hears the events and puts them in order.
// ============================================================

import { DiscordAPIError, Events, GatewayDispatchEvents } from "discord.js";
import type {
  Client,
  GatewayDispatchPayload,
  MessageReaction,
  PartialMessageReaction,
  User,
  PartialUser,
  Message,
  PartialMessage,
} from "discord.js";
import type { MongoClient } from "mongodb";
import config from "#root/config.ts";
import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import { runEventHandler } from "#root/services/discord/EventHandler.ts";
import {
  isHighlightable,
  noteDeleted,
  redrawOutdated,
  updateHighlight,
} from "#root/services/discord/HighlightBoard.ts";
import {
  ensureHighlightIndexes,
  markOutdated,
  rememberArchivedPlaces,
} from "#root/services/discord/HighlightPosts.ts";
import type { DeletedKind } from "#root/services/discord/HighlightPosts.ts";
import EventReactJob from "#root/jobs/event-driven/ReactJob.ts";
import LogFormatter from "#root/formatters/LogFormatter.ts";
import MongoService from "#root/services/MongoService.ts";
import ActivityGold from "#root/commands/utility/gold/activityGold.ts";

const FIRST_RETRY_MS = 60 * 1000;
const LONGEST_RETRY_MS = 60 * 60 * 1000;

let line: Promise<void> = Promise.resolve();

/** Works on cards one at a time, in the order of the events. */
function inLine(work: () => Promise<void>): Promise<void> {
  line = line.then(work).catch((error: unknown) => {
    const code = error instanceof DiscordAPIError ? error.code : "N/A";
    console.error(
      `[ReactionHighlights] Queue item failed (code ${code}): ${(error as Error).message}`,
    );
  });
  return line;
}

/**
 * The same for work that nothing else would bring up again: a deletion is
 * reported once. What fails is done over, each time after a longer pause.
 */
function inLineUntilDone(
  work: () => Promise<void>,
  retryMs = FIRST_RETRY_MS,
): Promise<void> {
  return inLine(async () => {
    try {
      await work();
    } catch (error: unknown) {
      const nextRetryMs = Math.min(retryMs * 2, LONGEST_RETRY_MS);
      setTimeout(
        () => void inLineUntilDone(work, nextRetryMs),
        retryMs,
      ).unref();
      throw error;
    }
  });
}

/**
 * Something was deleted: messages, or a channel or thread with all it held.
 * Cards that show it go, and cards that quote it are drawn without it. Done
 * once those cards are marked, for the marks outlast a restart.
 */
function withdraw(
  client: Client,
  kind: DeletedKind,
  ids: string[],
): Promise<void> {
  noteDeleted(kind, ids);
  return new Promise((resolve) => {
    void inLineUntilDone(async () => {
      const isShown = await markOutdated(kind, ids);
      resolve();
      if (isShown) await redrawOutdated(client);
    });
  });
}

/**
 * The deletions in Discord's own words, by id alone. discord.js reports a
 * message only when it holds the channel or thread, and an archived thread
 * has left its cache. Of a deleted thread, DeletedThreadWatch hears.
 */
async function handleGatewayEvent(
  client: Client,
  { t: type, d: data }: GatewayDispatchPayload,
) {
  switch (type) {
    case GatewayDispatchEvents.MessageDelete:
      if (data.guild_id === config.GUILD_ID_PRIMARY)
        await withdraw(client, "message", [data.id]);
      break;
    case GatewayDispatchEvents.MessageDeleteBulk:
      if (data.guild_id === config.GUILD_ID_PRIMARY)
        await withdraw(client, "message", data.ids);
      break;
    case GatewayDispatchEvents.ChannelDelete:
      if (data.guild_id === config.GUILD_ID_PRIMARY)
        await withdraw(client, "channel", [data.id]);
      break;
  }
}

/** Keeps the archived message's reactions current; false when it is gone. */
async function syncReactions(
  message: Message | PartialMessage,
): Promise<boolean> {
  try {
    if (message.partial) await message.fetch();
    await DiscordUtilityService.syncReactionsToMongo(
      message as Message,
      MongoService.getClient("local")!,
    );
    return true;
  } catch (syncErr: unknown) {
    console.warn(
      `[ReactionHighlights] MongoDB reaction sync failed: ${(syncErr as Error).message}`,
    );
    return false;
  }
}

/**
 * Queue a reaction event for sequential processing.
 * Runs EventReactJob first, then queues for highlight processing.
 */
async function handleReactionCreate(
  client: Client,
  mongo: MongoClient,
  reaction: MessageReaction | PartialMessageReaction,
  user: User | PartialUser,
) {
  const { message } = reaction;
  // No guild on a reaction in a DM.
  if (message.guild?.id !== config.GUILD_ID_PRIMARY) return;

  await EventReactJob.processJob(
    client,
    reaction as MessageReaction,
    user as User,
  );

  // Always sync regardless of channel — keeps the Messages
  // collection current for the SSE-powered DiscordChatComponent.
  if (!(await syncReactions(message))) return;

  // Silent gold to the message author per unique reactor (capped/day)
  void ActivityGold.handleReactionReceived({
    message: message as Message,
    reactor: user as User,
  });

  if (!(await isHighlightable(message))) return;
  console.log(
    ...LogFormatter.reactionAdded(
      "handleReactionCreate",
      user as User,
      reaction as MessageReaction,
    ),
  );
  await inLine(() => updateHighlight(client, message, true));
}

/**
 * Reactions were taken back — one, all of an emoji, or all of them: the
 * archive follows, and so does the message's card if it has one.
 */
async function handleReactionsRemoved(
  client: Client,
  message: Message | PartialMessage,
) {
  if (message.guild?.id !== config.GUILD_ID_PRIMARY) return;
  if (!(await syncReactions(message))) return;
  await inLine(() => updateHighlight(client, message, false));
}

/** Listens for everything a card depends on. */
function listen(client: Client, mongo: MongoClient) {
  const removed = (name: string, message: Message | PartialMessage) =>
    void runEventHandler(name, () => handleReactionsRemoved(client, message));

  client.on(
    Events.MessageReactionAdd,
    (reaction, user) =>
      void runEventHandler("messageReactionAdd", () =>
        handleReactionCreate(client, mongo, reaction, user),
      ),
  );
  client.on(Events.MessageReactionRemove, ({ message }) =>
    removed("messageReactionRemove", message),
  );
  client.on(Events.MessageReactionRemoveEmoji, ({ message }) =>
    removed("messageReactionRemoveEmoji", message),
  );
  client.on(Events.MessageReactionRemoveAll, (message) =>
    removed("messageReactionRemoveAll", message),
  );
  client.on(
    Events.Raw,
    (packet: GatewayDispatchPayload) =>
      void runEventHandler("raw", () => handleGatewayEvent(client, packet)),
  );

  void runEventHandler("highlightIndexes", ensureHighlightIndexes);
  // First in line: a deletion finds an old card only by what this fills in.
  void runEventHandler("highlightPlaces", () =>
    inLineUntilDone(rememberArchivedPlaces),
  );
  client.once(
    Events.ClientReady,
    () =>
      void runEventHandler("outdatedHighlights", () =>
        inLineUntilDone(() => redrawOutdated(client)),
      ),
  );
}

export default { listen, withdraw };
