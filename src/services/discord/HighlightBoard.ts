// ============================================================
// HighlightBoard — the cards in #highlights
// ============================================================
// Posts, edits and removes them. HighlightCard counts the reactions and
// lays a card out, HighlightPosts remembers where it is, and
// ReactionHighlights decides when.
// ============================================================

import type {
  Channel,
  Client,
  Message,
  PartialMessage,
  TextChannel,
} from "discord.js";
import ActivityGold from "#root/commands/utility/gold/activityGold.ts";
import config from "#root/config.ts";
import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import ScraperService from "#root/services/ScraperService.ts";
import {
  mayBeRepeated,
  threadParentId,
} from "#root/services/discord/ChannelVisibility.ts";
import {
  buildHighlightCard,
  readQuote,
  tallyReactions,
} from "#root/services/discord/HighlightCard.ts";
import type {
  HighlightCard,
  ReactionTally,
} from "#root/services/discord/HighlightCard.ts";
import {
  findHighlight,
  findOutdated,
  forgetHighlight,
  saveHighlight,
} from "#root/services/discord/HighlightPosts.ts";
import type {
  DeletedKind,
  StoredPost,
} from "#root/services/discord/HighlightPosts.ts";
import { isClosed, isGone } from "#root/services/discord/ReadErrors.ts";
import { avatarUrlOf } from "#root/utilities/discord-format.ts";
import BoundedMap from "#root/utilities/BoundedMap.ts";

/** Different people whose reactions make a message a highlight. */
const REACTORS_FOR_HIGHLIGHT = 5;

// ─── What is gone ───────────────────────────────────────────────

const rememberLately = () => new BoundedMap<string, true>(5000, 60 * 60 * 1000);

/**
 * What was deleted lately: discord.js still holds the text of a message
 * whose card waits in line. Two lists, for a thread has the id of the
 * message it began with, and that message may well be left standing.
 */
const deletedLately = { message: rememberLately(), channel: rememberLately() };

export function noteDeleted(kind: DeletedKind, ids: string[]): void {
  for (const id of ids) deletedLately[kind].set(id, true);
}

function isDeleted(message: Message): boolean {
  // discord.js lets go of a deleted channel and of the threads under it.
  const channel = message.channel as Channel | null;
  if (!channel || deletedLately.message.has(message.id)) return true;
  const places = [channel.id, threadParentId(channel)];
  return places.some((id) => id && deletedLately.channel.has(id));
}

// ─── What may be shown ──────────────────────────────────────────

/**
 * Whether a message may be shown in #highlights: not from that channel
 * itself, nor a notice Discord wrote ("X joined"), nor from a channel
 * whose messages may not be repeated. Bots' messages may: members enjoy
 * highlighting what Lupos answers.
 */
export async function isHighlightable(
  message: Message | PartialMessage,
): Promise<boolean> {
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
    console.warn(`[HighlightBoard] Skipping deleted message ${message.id}`);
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

// ─── The cards ──────────────────────────────────────────────────

export function highlightsChannel(client: Client): TextChannel {
  return DiscordUtilityService.getChannelById(
    client,
    config.CHANNEL_ID_HIGHLIGHTS!,
  ) as TextChannel;
}

/**
 * Edits the card there is. False when a moderator deleted it from the
 * channel; anything else that stops the edit is a real failure.
 */
async function editCard(
  client: Client,
  { highlightMessageId }: StoredPost,
  card: HighlightCard,
): Promise<boolean> {
  try {
    const { messages } = highlightsChannel(client);
    await messages.edit(highlightMessageId, card);
    return true;
  } catch (error: unknown) {
    if (!isGone(error)) throw error;
    return false;
  }
}

/**
 * Edits the message's card, or posts one when there is none, or it was
 * deleted from the channel, and `isContender` allows it. Resolves with
 * whether #highlights now shows the message as it is.
 */
export async function draw(
  client: Client,
  message: Message,
  {
    existing,
    isContender,
  }: { existing: StoredPost | null; isContender: boolean },
): Promise<boolean> {
  const tally = await readTally(message);
  if (!tally) return false;
  const isHighlight = isContender && tally.people >= REACTORS_FOR_HIGHLIGHT;
  if (!existing && !isHighlight) return false;

  const { author, guild, channel } = message;
  const authorName = DiscordUtilityService.getDisplayNameFromUserOrMember({
    member: message.member ?? undefined,
    user: author,
  });
  if (!authorName) return false;
  const quote = await readQuote(client, message);
  const tenorImage = await findTenorImage(message.content);
  // Deleted while it waited or was being read: its deletion is next in line.
  if (isDeleted(message)) return false;
  const card = buildHighlightCard({
    message,
    authorName,
    avatarUrl: avatarUrlOf(author, message.member) ?? "",
    tally,
    quote,
    tenorImage,
  });

  let highlightMessageId = existing?.highlightMessageId;
  let isShown = existing !== null && (await editCard(client, existing, card));
  if (!isShown && isHighlight) {
    highlightMessageId = (await highlightsChannel(client).send(card)).id;
    isShown = true;
  }
  await saveHighlight({
    messageId: message.id,
    highlightMessageId: highlightMessageId!,
    guildId: guild!.id,
    channelId: channel.id,
    parentChannelId: threadParentId(channel),
    quotedMessageId: quote?.source?.messageId ?? null,
    quotedChannelId: quote?.source?.channelId ?? null,
    quotedParentChannelId: quote?.source?.parentChannelId ?? null,
  });
  // First time this message reaches #highlights — silent author bonus.
  if (!existing) void ActivityGold.grantHighlightBonus(message);
  return isShown;
}

/**
 * Brings the message's card up to date with its reactions and its quote.
 * One is posted only where `mayPost`: a reaction was added, not taken back.
 */
export async function updateHighlight(
  client: Client,
  message: Message | PartialMessage,
  mayPost: boolean,
): Promise<void> {
  if (message.partial) await message.fetch();
  if (!(await isHighlightable(message))) return;

  // More reactions than this were needed in any case: most messages are
  // settled without asking Discord who reacted.
  const reactions = message.reactions.cache.reduce(
    (sum, { count }) => sum + (count ?? 0),
    0,
  );
  const isContender = mayPost && reactions >= REACTORS_FOR_HIGHLIGHT;
  const existing = await findHighlight(message.id);
  if (!existing && !isContender) return;
  await draw(client, message as Message, { existing, isContender });
}

/** Takes a card out of #highlights; one a moderator took out is fine, too. */
export async function removeCard(
  client: Client,
  post: StoredPost,
): Promise<void> {
  try {
    await highlightsChannel(client).messages.delete(post.highlightMessageId);
  } catch (error: unknown) {
    if (!isGone(error)) throw error;
  }
  await forgetHighlight(post.messageId);
}

/** The message as Discord has it now, or null when it can be read no more. */
export async function readSource(
  client: Client,
  { messageId, channelId }: StoredPost,
): Promise<Message | null> {
  if (deletedLately.message.has(messageId)) return null;
  try {
    // An archived thread has left the cache, and is still there.
    const channel = (await client.channels.fetch(channelId)) as TextChannel;
    return await channel.messages.fetch({ message: messageId, force: true });
  } catch (error: unknown) {
    if (isGone(error) || isClosed(error)) return null;
    throw error;
  }
}

/**
 * Draws a card again from what is left. When its own message cannot be
 * read any more the card goes: it would keep showing what was deleted.
 */
export async function redrawCard(
  client: Client,
  post: StoredPost,
): Promise<void> {
  const message = await readSource(client, post);
  if (!message || !(await isHighlightable(message))) {
    return removeCard(client, post);
  }
  await draw(client, message, { existing: post, isContender: false });
}

/**
 * Settles every card marked outdated. One that Discord does not let go of
 * does not keep the others; it stays marked, and is reported at the end.
 */
export async function redrawOutdated(client: Client): Promise<void> {
  const failures: unknown[] = [];
  for (const post of await findOutdated()) {
    await redrawCard(client, post).catch((error) => failures.push(error));
  }
  if (failures.length === 0) return;
  throw new Error(
    `${failures.length} card(s) still show something deleted: ${(failures[0] as Error).message}`,
  );
}
