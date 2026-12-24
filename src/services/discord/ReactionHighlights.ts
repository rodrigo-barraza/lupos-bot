// ============================================================
// ReactionHighlights — Reaction-Based Highlight System
// ============================================================
// When a message accumulates enough unique reactors, it gets
// posted (or updated) as an embed in the #highlights channel —
// if everyone could read it where it was written. HighlightCard
// counts the reactions and lays the post out.
// ============================================================

import type { Client, MessageReaction, PartialMessageReaction, User, PartialUser, TextChannel, Message, PartialMessage, EmbedBuilder } from "discord.js";
import type { MongoClient } from "mongodb";
import { DiscordAPIError, RESTJSONErrorCodes } from "discord.js";
import config from "#root/config.ts";
import utilities from "#root/utilities.ts";
import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import ScraperService from "#root/services/ScraperService.ts";
import DiscordState from "#root/services/discord/DiscordState.ts";
import { isReadableByEveryone } from "#root/services/discord/ChannelVisibility.ts";
import {
  buildHighlightEmbeds,
  readQuote,
  tallyReactions,
} from "#root/services/discord/HighlightCard.ts";
import type { ReactionTally } from "#root/services/discord/HighlightCard.ts";
import EventReactJob from "#root/jobs/event-driven/ReactJob.ts";
import LogFormatter from "#root/formatters/LogFormatter.ts";
import MongoService from "#root/services/MongoService.ts";
import ActivityGold from "#root/commands/utility/gold/activityGold.ts";

interface QueuedReaction {
  reaction: MessageReaction | PartialMessageReaction;
  user: User | PartialUser;
  /** The reaction was taken back: only a highlight already posted changes. */
  removed?: boolean;
}

/** Different people whose reactions make a message a highlight. */
const REACTORS_FOR_HIGHLIGHT = 5;

interface HighlightPostDocument {
  messageId: string;
  highlightMessageId: string;
  guildId: string;
  channelId: string;
  createdAt: Date;
}

const HIGHLIGHT_POSTS_COLLECTION = "HighlightPosts";

/**
 * Look up the highlight-channel message already posted for a source
 * message. The in-memory map only survives 4 hours (BoundedMap TTL) and
 * dies on restart, so Mongo is the durable source of truth — without it
 * a late reaction re-posts the highlight instead of editing it.
 */
async function findExistingHighlightId(messageId: string): Promise<string | null> {
  const cached = DiscordState.reactionMessages.get(messageId);
  if (cached) return cached;
  try {
    const doc = await MongoService.getDb("local")
      .collection<HighlightPostDocument>(HIGHLIGHT_POSTS_COLLECTION)
      .findOne({ messageId });
    return doc?.highlightMessageId ?? null;
  } catch (lookupErr: unknown) {
    console.warn(
      `[ReactionHighlights] Highlight lookup failed for ${messageId}: ${(lookupErr as Error).message}`,
    );
    return null;
  }
}

/**
 * Persist the source-message → highlight-message mapping so dedup
 * survives restarts and in-memory TTL eviction.
 */
async function saveHighlightPost(doc: HighlightPostDocument): Promise<void> {
  try {
    await MongoService.getDb("local")
      .collection<HighlightPostDocument>(HIGHLIGHT_POSTS_COLLECTION)
      .updateOne(
        { messageId: doc.messageId },
        { $set: doc },
        { upsert: true },
      );
  } catch (saveErr: unknown) {
    console.warn(
      `[ReactionHighlights] Highlight save failed for ${doc.messageId}: ${(saveErr as Error).message}`,
    );
  }
}

/**
 * Whether a message may be shown in #highlights: not from that channel
 * itself or the NSFW one, nor from a channel not everyone can read.
 */
function isHighlightable(message: Message | PartialMessage): boolean {
  return (
    message.channelId !== config.CHANNEL_ID_HIGHLIGHTS &&
    message.channelId !== config.CHANNEL_ID_BOOTY_BAE &&
    isReadableByEveryone(message.channel)
  );
}

/** The whole message a reaction is on, or null when it cannot be fetched. */
async function fetchReactedMessage(
  reaction: MessageReaction | PartialMessageReaction,
): Promise<Message | null> {
  try {
    if (reaction.partial) await reaction.fetch();
    if (reaction.message.partial) await reaction.message.fetch();
    return reaction.message as Message;
  } catch (error: unknown) {
    console.error("Error fetching partial reaction:", error);
    return null;
  }
}

/** The reactions as they stand, or null when the message is gone. */
async function readTally(message: Message): Promise<ReactionTally | null> {
  try {
    return await tallyReactions(message);
  } catch (fetchErr: unknown) {
    // Message was deleted between the reaction event and this fetch — non-critical
    if (fetchErr instanceof DiscordAPIError && (fetchErr.code === RESTJSONErrorCodes.UnknownMessage || fetchErr.code === RESTJSONErrorCodes.UnknownChannel)) {
      console.warn(`[ReactionHighlights] Skipping deleted message ${message.id} (code ${fetchErr.code})`);
      return null;
    }
    throw fetchErr;
  }
}

/** The animation a Tenor link in the text shows, or null. */
async function findTenorImage(content: string): Promise<string | null> {
  const url = content.match(/https:\/\/tenor\.com\/view\/\S*/)?.[0];
  if (!url) return null;
  const tenorImage = await ScraperService.scrapeTenor(url).catch(() => null);
  return tenorImage?.image ?? null;
}

/**
 * Edits the highlight already posted for this message. Posts one when there
 * is none, or it was deleted from the channel, and `mayPost`.
 */
async function publishHighlight(
  client: Client,
  message: Message,
  embeds: EmbedBuilder[],
  { existingMessageId, mayPost }: { existingMessageId: string | null; mayPost: boolean },
) {
  const targetChannel = DiscordUtilityService.getChannelById(
    client,
    config.CHANNEL_ID_HIGHLIGHTS!,
  ) as TextChannel;

  if (existingMessageId) {
    try {
      const highlight = await targetChannel.messages.fetch(existingMessageId);
      await highlight.edit({ embeds });
      DiscordState.reactionMessages.set(message.id, existingMessageId);
      return;
    } catch (fetchErr: unknown) {
      // Highlight message was deleted from the channel — fall through
      // and post a fresh one. Anything else is a real failure.
      if (!(fetchErr instanceof DiscordAPIError) || fetchErr.code !== RESTJSONErrorCodes.UnknownMessage) {
        throw fetchErr;
      }
    }
  }
  if (!mayPost) return;

  const highlight = await targetChannel.send({ embeds });
  DiscordState.reactionMessages.set(message.id, highlight.id);
  await saveHighlightPost({
    messageId: message.id,
    highlightMessageId: highlight.id,
    guildId: message.guild!.id,
    channelId: message.channelId,
    createdAt: new Date(),
  });
  // First time this message reaches #highlights — silent author bonus.
  if (!existingMessageId) void ActivityGold.grantHighlightBonus(message);
}

/**
 * Process a single reaction event — count the people who reacted,
 * post/update the highlight if there are enough of them.
 */
async function processCreateReaction(client: Client, queuedReaction: QueuedReaction) {
  const { reaction, user, removed } = queuedReaction;

  const message = await fetchReactedMessage(reaction);
  if (!message || !isHighlightable(message)) return;
  if (!removed) {
    console.log(...LogFormatter.reactionAdded("processCreateReaction", user as User, reaction as MessageReaction));
  }

  // With fewer reactions than it takes people there is nothing to ask
  // Discord or Mongo: most messages are settled here.
  const reactions = message.reactions.cache.reduce((sum, { count }) => sum + (count ?? 0), 0);
  const isContender = reactions >= REACTORS_FOR_HIGHLIGHT;
  if (!isContender && !removed && !DiscordState.reactionMessages.has(message.id)) return;

  const existingMessageId = await findExistingHighlightId(message.id);
  if (!existingMessageId && (removed || !isContender)) return;

  const tally = await readTally(message);
  if (!tally) return;
  const mayPost = !removed && tally.people >= REACTORS_FOR_HIGHLIGHT;
  if (!existingMessageId && !mayPost) return;

  const authorName = DiscordUtilityService.getDisplayNameFromUserOrMember({
    member: message.member ?? undefined,
    user: message.author,
  });
  if (!authorName) return;

  const embeds = buildHighlightEmbeds({
    message,
    authorName,
    avatarUrl: utilities.getDiscordAvatarUrl(message.author.id, message.author.avatar) || "",
    tally,
    quote: await readQuote(client, message),
    tenorImage: await findTenorImage(message.content),
  });
  await publishHighlight(client, message, embeds, { existingMessageId, mayPost });
}

/** Queues a reaction and works the queue off, one at a time. */
async function processInOrder(client: Client, queuedReaction: QueuedReaction) {
  DiscordState.reactionQueue.push(queuedReaction);
  if (DiscordState.isProcessingOnReactionQueue) return;

  DiscordState.isProcessingOnReactionQueue = true;
  while (DiscordState.reactionQueue.length > 0) {
    const nextReaction = DiscordState.reactionQueue.shift() as QueuedReaction;
    try {
      await processCreateReaction(client, nextReaction);
    } catch (err: unknown) {
      const code = err instanceof DiscordAPIError ? err.code : "N/A";
      console.error(`[ReactionHighlights] Queue item failed (code ${code}): ${(err as Error).message}`);
    }
  }
  DiscordState.isProcessingOnReactionQueue = false;
}

/**
 * Queue a reaction event for sequential processing.
 * Runs EventReactJob first, then queues for highlight processing.
 */
async function handleReactionCreate(client: Client, mongo: MongoClient, reaction: MessageReaction | PartialMessageReaction, user: User | PartialUser) {
  // No guild on a reaction in a DM.
  if (reaction.message.guild?.id !== config.GUILD_ID_PRIMARY) return;

  await EventReactJob.processJob(client, mongo, reaction as MessageReaction, user as User);

  // ── Sync reactions to MongoDB ─────────────────────────────────
  // Always sync regardless of channel — keeps the Messages
  // collection current for the SSE-powered DiscordChatComponent.
  try {
    if (reaction.partial) await reaction.fetch();
    if (reaction.message.partial) await reaction.message.fetch();
    const localMongo = MongoService.getClient("local")!;
    await DiscordUtilityService.syncReactionsToMongo(reaction.message as Message<boolean>, localMongo);
  } catch (syncErr: unknown) {
    console.warn(`[ReactionHighlights] MongoDB reaction sync failed: ${(syncErr as Error).message}`);
  }

  // Silent gold to the message author per unique reactor (capped/day) —
  // partials were fetched above; skip if the fetch failed.
  if (!reaction.partial && !reaction.message.partial) {
    void ActivityGold.handleReactionReceived({
      message: reaction.message as Message,
      reactor: user as User,
    });
  }

  if (!isHighlightable(reaction.message)) return;
  await processInOrder(client, { reaction, user });
}

/**
 * Handle a reaction removal — sync updated reactions to MongoDB, and
 * bring the message's highlight, if it has one, down to them.
 */
async function handleReactionRemove(client: Client, _mongo: MongoClient, reaction: MessageReaction | PartialMessageReaction, user: User | PartialUser) {
  if (reaction.message.guild?.id !== config.GUILD_ID_PRIMARY) return;

  try {
    if (reaction.partial) await reaction.fetch();
    if (reaction.message.partial) await reaction.message.fetch();
    const localMongo = MongoService.getClient("local")!;
    await DiscordUtilityService.syncReactionsToMongo(reaction.message as Message<boolean>, localMongo);
  } catch (syncErr: unknown) {
    // Partial fetch can fail if the message was deleted — non-critical
    if (!(syncErr instanceof DiscordAPIError) || syncErr.code !== RESTJSONErrorCodes.UnknownMessage) {
      console.warn(`[ReactionHighlights] MongoDB reaction remove sync failed: ${(syncErr as Error).message}`);
    }
  }

  if (!isHighlightable(reaction.message)) return;
  await processInOrder(client, { reaction, user, removed: true });
}

export default { handleReactionCreate, handleReactionRemove, processCreateReaction };
