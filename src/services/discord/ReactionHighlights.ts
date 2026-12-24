// ============================================================
// ReactionHighlights — Reaction-Based Highlight System
// ============================================================
// When a message accumulates enough unique reactors, it gets
// posted (or updated) as an embed in the #highlights channel —
// if it may be repeated outside the channel it was written in.
// HighlightCard counts the reactions and lays the post out,
// HighlightPosts remembers it. A card follows its message: reactions
// taken back, and the deletion of what it shows or quotes.
// ============================================================

import { DiscordAPIError, Events, GatewayDispatchEvents, RESTJSONErrorCodes } from "discord.js";
import type { Client, EmbedBuilder, GatewayDispatchPayload, MessageReaction, PartialMessageReaction, User, PartialUser, TextChannel, Message, PartialMessage } from "discord.js";
import type { MongoClient } from "mongodb";
import config from "#root/config.ts";
import utilities from "#root/utilities.ts";
import DiscordUtilityService, { runEventHandler } from "#root/services/DiscordUtilityService.ts";
import ScraperService from "#root/services/ScraperService.ts";
import { mayBeRepeated } from "#root/services/discord/ChannelVisibility.ts";
import {
  buildHighlightEmbeds,
  readQuote,
  tallyReactions,
} from "#root/services/discord/HighlightCard.ts";
import type { ReactionTally } from "#root/services/discord/HighlightCard.ts";
import {
  ensureHighlightIndexes,
  findHighlight,
  findHighlightsAbout,
  forgetHighlight,
  saveHighlight,
} from "#root/services/discord/HighlightPosts.ts";
import type { DeletedKind, HighlightPost } from "#root/services/discord/HighlightPosts.ts";
import EventReactJob from "#root/jobs/event-driven/ReactJob.ts";
import LogFormatter from "#root/formatters/LogFormatter.ts";
import MongoService from "#root/services/MongoService.ts";
import ActivityGold from "#root/commands/utility/gold/activityGold.ts";
import BoundedMap from "#root/utilities/BoundedMap.ts";

/** Different people whose reactions make a message a highlight. */
const REACTORS_FOR_HIGHLIGHT = 5;

/**
 * Messages and threads deleted lately. discord.js still holds the text of
 * one while its card waits in line; nothing here may be posted any more.
 */
const deletedLately = new BoundedMap<string, true>(5000, 60 * 60 * 1000);

function isDeleted(message: Message): boolean {
  return deletedLately.has(message.id) || deletedLately.has(message.channelId);
}

let line: Promise<void> = Promise.resolve();

/** Works on cards one at a time, in the order of the events. */
function inLine(work: () => Promise<void>): Promise<void> {
  line = line.then(work).catch((error: unknown) => {
    const code = error instanceof DiscordAPIError ? error.code : "N/A";
    console.error(`[ReactionHighlights] Queue item failed (code ${code}): ${(error as Error).message}`);
  });
  return line;
}

/** Whether Discord answered that the message, or its channel, is gone. */
function isGone(error: unknown): boolean {
  return (
    error instanceof DiscordAPIError &&
    (error.code === RESTJSONErrorCodes.UnknownMessage || error.code === RESTJSONErrorCodes.UnknownChannel)
  );
}

/**
 * Whether a message may be shown in #highlights: not from that channel
 * itself, nor a notice Discord wrote ("X joined"), nor from a channel
 * whose messages may not be repeated. Bots' messages may: members enjoy
 * highlighting what Lupos answers.
 */
async function isHighlightable(message: Message | PartialMessage): Promise<boolean> {
  return (
    message.channelId !== config.CHANNEL_ID_HIGHLIGHTS &&
    !message.system &&
    (await mayBeRepeated(message.channel))
  );
}

/** The reactions as they stand, or null when the message is gone. */
async function readTally(message: Message): Promise<ReactionTally | null> {
  try {
    return await tallyReactions(message);
  } catch (error: unknown) {
    // Message was deleted between the reaction event and this fetch — non-critical
    if (!isGone(error)) throw error;
    console.warn(`[ReactionHighlights] Skipping deleted message ${message.id}`);
    return null;
  }
}

/** The animation a Tenor link in the text shows, or null. */
async function findTenorImage(content: string): Promise<string | null> {
  const open = content.replace(/\|\|[\s\S]*?\|\|/g, "");
  const url = open.match(/https:\/\/tenor\.com\/view\/\S*/)?.[0];
  if (!url) return null;
  const tenorImage = await ScraperService.scrapeTenor(url).catch(() => null);
  return tenorImage?.image ?? null;
}

function highlightsChannel(client: Client): TextChannel {
  return DiscordUtilityService.getChannelById(
    client,
    config.CHANNEL_ID_HIGHLIGHTS!,
  ) as TextChannel;
}

/**
 * Edits the card there is. False when a moderator deleted it from the
 * channel; anything else that stops the edit is a real failure.
 */
async function editCard(client: Client, { highlightMessageId }: HighlightPost, embeds: EmbedBuilder[]): Promise<boolean> {
  try {
    const highlight = await highlightsChannel(client).messages.fetch(highlightMessageId);
    await highlight.edit({ embeds });
    return true;
  } catch (error: unknown) {
    if (!isGone(error)) throw error;
    return false;
  }
}

/**
 * Brings the message's card up to date with its reactions and its quote.
 * Posts one when there is none, or it was deleted from the channel, and
 * `mayPost`: a reaction was added, not taken back.
 */
async function updateHighlight(client: Client, message: Message | PartialMessage, mayPost: boolean) {
  if (message.partial) await message.fetch();
  if (!(await isHighlightable(message))) return;

  // More reactions than this were needed in any case: most messages are
  // settled without asking Discord who reacted.
  const reactions = message.reactions.cache.reduce((sum, { count }) => sum + (count ?? 0), 0);
  const isContender = mayPost && reactions >= REACTORS_FOR_HIGHLIGHT;
  const existing = await findHighlight(message.id);
  if (!existing && !isContender) return;

  const tally = await readTally(message as Message);
  if (!tally) return;
  const isHighlight = isContender && tally.people >= REACTORS_FOR_HIGHLIGHT;
  if (!existing && !isHighlight) return;

  await publishHighlight(client, message as Message, tally, { existing, isHighlight });
}

async function publishHighlight(
  client: Client,
  message: Message,
  tally: ReactionTally,
  { existing, isHighlight }: { existing: HighlightPost | null; isHighlight: boolean },
) {
  const authorName = DiscordUtilityService.getDisplayNameFromUserOrMember({
    member: message.member ?? undefined,
    user: message.author,
  });
  if (!authorName) return;

  const quote = await readQuote(client, message);
  const tenorImage = await findTenorImage(message.content);
  // Deleted while it waited or was being read: its deletion is next in line.
  if (isDeleted(message)) return;
  const embeds = buildHighlightEmbeds({
    message,
    authorName,
    avatarUrl: utilities.getDiscordAvatarUrl(message.author.id, message.author.avatar) || "",
    tally,
    quote,
    tenorImage,
  });

  let highlightMessageId = existing?.highlightMessageId;
  if (!existing || !(await editCard(client, existing, embeds))) {
    if (!isHighlight) return;
    highlightMessageId = (await highlightsChannel(client).send({ embeds })).id;
  }
  await saveHighlight({
    messageId: message.id,
    highlightMessageId: highlightMessageId!,
    guildId: message.guild!.id,
    channelId: message.channelId,
    quotedMessageId: quote?.source?.messageId ?? null,
    quotedChannelId: quote?.source?.channelId ?? null,
  });
  // First time this message reaches #highlights — silent author bonus.
  if (!existing) void ActivityGold.grantHighlightBonus(message);
}

/** Takes a card out of #highlights; one a moderator took out is fine, too. */
async function removeCard(client: Client, post: HighlightPost) {
  try {
    await highlightsChannel(client).messages.delete(post.highlightMessageId);
  } catch (error: unknown) {
    if (!isGone(error)) throw error;
  }
  await forgetHighlight(post.messageId);
}

/**
 * Draws a card again without the quote that was deleted. When its own
 * message cannot be read any more, the card goes: it would keep the quote.
 */
async function redrawCard(client: Client, post: HighlightPost) {
  const channel = client.channels.cache.get(post.channelId) as TextChannel | undefined;
  const message = await channel?.messages
    .fetch({ message: post.messageId, force: true })
    .catch((error: unknown) => {
      if (isGone(error)) return undefined;
      throw error;
    });
  if (!message || !(await isHighlightable(message))) return removeCard(client, post);
  await updateHighlight(client, message, false);
}

/**
 * Something was deleted: messages, or a thread with all it held. Its cards
 * go, and cards that quote it are drawn again without it. One card that
 * Discord does not let go of does not keep the others.
 */
function handleDeleted(client: Client, kind: DeletedKind, ids: string[]): Promise<void> {
  for (const id of ids) deletedLately.set(id, true);
  return inLine(async () => {
    const shown = await findHighlightsAbout(kind, "shown", ids);
    const removals = await Promise.allSettled(shown.map((post) => removeCard(client, post)));
    const quoting = await findHighlightsAbout(kind, "quoted", ids);
    const redraws = await Promise.allSettled(quoting.map((post) => redrawCard(client, post)));
    for (const result of [...removals, ...redraws]) {
      if (result.status === "rejected") {
        console.error(`[ReactionHighlights] A card still shows something deleted: ${(result.reason as Error).message}`);
      }
    }
  });
}

/**
 * The deletions in Discord's own words, by id alone. discord.js reports
 * one only when it holds the channel or thread, and an archived thread has
 * left its cache.
 */
async function handleGatewayEvent(client: Client, { t: type, d: data }: GatewayDispatchPayload) {
  if (type === GatewayDispatchEvents.MessageDelete && data.guild_id === config.GUILD_ID_PRIMARY) {
    await handleDeleted(client, "message", [data.id]);
  }
  if (type === GatewayDispatchEvents.MessageDeleteBulk && data.guild_id === config.GUILD_ID_PRIMARY) {
    await handleDeleted(client, "message", data.ids);
  }
  if (type === GatewayDispatchEvents.ThreadDelete && data.guild_id === config.GUILD_ID_PRIMARY) {
    await handleDeleted(client, "channel", [data.id]);
  }
}

/** Keeps the archived message's reactions current; false when it is gone. */
async function syncReactions(message: Message | PartialMessage): Promise<boolean> {
  try {
    if (message.partial) await message.fetch();
    await DiscordUtilityService.syncReactionsToMongo(message as Message, MongoService.getClient("local")!);
    return true;
  } catch (syncErr: unknown) {
    console.warn(`[ReactionHighlights] MongoDB reaction sync failed: ${(syncErr as Error).message}`);
    return false;
  }
}

/**
 * Queue a reaction event for sequential processing.
 * Runs EventReactJob first, then queues for highlight processing.
 */
async function handleReactionCreate(client: Client, mongo: MongoClient, reaction: MessageReaction | PartialMessageReaction, user: User | PartialUser) {
  const { message } = reaction;
  // No guild on a reaction in a DM.
  if (message.guild?.id !== config.GUILD_ID_PRIMARY) return;

  await EventReactJob.processJob(client, mongo, reaction as MessageReaction, user as User);

  // Always sync regardless of channel — keeps the Messages
  // collection current for the SSE-powered DiscordChatComponent.
  if (!(await syncReactions(message))) return;

  // Silent gold to the message author per unique reactor (capped/day)
  void ActivityGold.handleReactionReceived({
    message: message as Message,
    reactor: user as User,
  });

  if (!(await isHighlightable(message))) return;
  console.log(...LogFormatter.reactionAdded("handleReactionCreate", user as User, reaction as MessageReaction));
  await inLine(() => updateHighlight(client, message, true));
}

/**
 * Reactions were taken back — one, all of an emoji, or all of them: the
 * archive follows, and so does the message's card if it has one.
 */
async function handleReactionsRemoved(client: Client, message: Message | PartialMessage) {
  if (message.guild?.id !== config.GUILD_ID_PRIMARY) return;
  if (!(await syncReactions(message))) return;
  await inLine(() => updateHighlight(client, message, false));
}

/** Listens for everything a card depends on. */
function listen(client: Client, mongo: MongoClient) {
  const removed = (name: string, message: Message | PartialMessage) =>
    void runEventHandler(name, () => handleReactionsRemoved(client, message));

  client.on(Events.MessageReactionAdd, (reaction, user) =>
    void runEventHandler("messageReactionAdd", () => handleReactionCreate(client, mongo, reaction, user)));
  client.on(Events.MessageReactionRemove, ({ message }) => removed("messageReactionRemove", message));
  client.on(Events.MessageReactionRemoveEmoji, ({ message }) => removed("messageReactionRemoveEmoji", message));
  client.on(Events.MessageReactionRemoveAll, (message) => removed("messageReactionRemoveAll", message));
  client.on(Events.Raw, (packet: GatewayDispatchPayload) =>
    void runEventHandler("raw", () => handleGatewayEvent(client, packet)));
  void runEventHandler("highlightIndexes", ensureHighlightIndexes);
}

export default { listen };
