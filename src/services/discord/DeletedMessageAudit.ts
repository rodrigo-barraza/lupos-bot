// ============================================================
// DeletedMessageAudit — what #deleted-messages shows of a deletion
// ============================================================
// One embed per deleted message, from the message itself or from the
// archive's copy. A burst (somebody clearing their history, a purge) is
// not posted message by message: past a small allowance deletions are
// counted and posted as one summary.
// ============================================================

import { EmbedBuilder, embedLength } from "discord.js";
import type { Client, GuildMember, Message, TextChannel } from "discord.js";
import type { Document, MongoClient } from "mongodb";
import config from "#root/config.ts";
import { MONGO_DB_NAME } from "#root/constants.ts";
import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import { errorMessage } from "#root/services/discord/errors.ts";
import { clipped } from "#root/services/discord/ReplyChunks.ts";
import utilities from "#root/utilities.ts";
import { avatarUrlOf } from "#root/utilities/discord-format.ts";

const DELETED_COLOR = 0xed4245; // Discord red color

/** What Discord takes of text in the embeds of one message together. */
const MESSAGE_EMBED_TEXT_LIMIT = 6000;
/** Discord takes at most this many characters in one field. */
const FIELD_LIMIT = 1024;

/** Deletions shown in full before a burst is summarised... */
export const ENTRY_ALLOWANCE = 10;
/** ...and how long it takes to earn one of them back. */
export const ENTRY_REFILL_MS = 2 * 60_000;
/** How long counted deletions gather before their summary is posted. */
export const SUMMARY_DELAY_MS = 5 * 60_000;

interface DeletedAttachment {
  name: string;
  url: string;
  size: number;
  contentType: string | null;
}

interface DeletedSticker {
  name: string;
  url: string;
}

/** What the audit entry needs, wherever the message was found. */
export interface DeletedMessage {
  id: string;
  guildId: string;
  channelId: string;
  authorId: string;
  authorAvatarUrl: string | null;
  authorIsBot: boolean;
  /** Null when nothing is known of who wrote it. */
  name: string | null;
  createdAt: Date;
  content: string;
  attachments: DeletedAttachment[];
  stickers: DeletedSticker[];
  repliesTo: { channelId: string; messageId: string } | null;
}

function repliedMessage(
  reference: { channelId?: string; messageId?: string } | null | undefined,
): DeletedMessage["repliesTo"] {
  if (!reference?.channelId || !reference.messageId) return null;
  return { channelId: reference.channelId, messageId: reference.messageId };
}

export function deletedFromMessage(message: Message): DeletedMessage {
  return {
    id: message.id,
    guildId: message.guildId ?? "",
    channelId: message.channelId,
    authorId: message.author.id,
    authorAvatarUrl: avatarUrlOf(message.author, message.member),
    authorIsBot: message.author.bot,
    name: DiscordUtilityService.getDisplayNameFromUserOrMember({
      member: message.member ?? undefined,
      user: message.author,
    }),
    createdAt: message.createdAt,
    content: message.content,
    attachments: [...message.attachments.values()],
    stickers: [...message.stickers.values()],
    repliesTo: repliedMessage(message.reference),
  };
}

/**
 * Media as Discord served it: the archive links its own copies, whose
 * address may only open inside the home network.
 */
function withDiscordUrls<T extends { url: string }>(
  media: T[] | undefined,
  mediaArchive: Record<string, { publicUrl?: string }> | undefined,
): T[] {
  // Reversed, so that of two addresses of one file the first one stands.
  const originals = new Map(
    Object.entries(mediaArchive ?? {})
      .reverse()
      .map(([url, copy]) => [copy?.publicUrl, url]),
  );
  return (media ?? []).map((item) => ({
    ...item,
    url: originals.get(item.url) ?? item.url,
  }));
}

function deletedFromDocument(document: Document): DeletedMessage {
  const author = document.author ?? {};
  return {
    id: document.id,
    guildId: document.guildId ?? "",
    channelId: document.channelId,
    authorId: author.id ?? "",
    authorAvatarUrl: avatarUrlOf(author, {
      avatar: document.member?.avatar,
      guild: { id: document.guildId },
    } as GuildMember),
    authorIsBot: Boolean(author.bot),
    name:
      author.displayName ??
      document.member?.displayName ??
      author.username ??
      null,
    createdAt: new Date(document.createdTimestamp),
    content: document.content ?? "",
    attachments: withDiscordUrls<DeletedAttachment>(
      document.attachments,
      document.mediaArchive,
    ),
    stickers: withDiscordUrls<DeletedSticker>(
      document.stickers,
      document.mediaArchive,
    ),
    repliesTo: repliedMessage(document.reference),
  };
}

/** The archive's copy of a message Discord no longer has, or null. */
export async function deletedFromArchive(
  mongo: MongoClient,
  messageId: string,
): Promise<DeletedMessage | null> {
  try {
    const document = await mongo
      .db(MONGO_DB_NAME)
      .collection("Messages")
      .findOne({ id: messageId });
    return document ? deletedFromDocument(document) : null;
  } catch (error: unknown) {
    console.warn(
      `🗑️ [DeletedMessageAudit] No archive copy of deleted message ${messageId}: ${errorMessage(error)}`,
    );
    return null;
  }
}

function buildMainEmbed(client: Client, deleted: DeletedMessage) {
  const channelName = DiscordUtilityService.getChannelName(
    client,
    deleted.channelId,
  );
  const messageURL = utilities.getDiscordMessageUrl(
    deleted.guildId,
    deleted.channelId,
    deleted.id,
  );
  const embed = new EmbedBuilder()
    .setTitle(`🗑️ Deleted Message in #${channelName}`)
    .setURL(messageURL)
    .setAuthor({
      name: deleted.name as string,
      iconURL: deleted.authorAvatarUrl ?? undefined,
      url: messageURL,
    })
    .setColor(DELETED_COLOR)
    .setTimestamp(deleted.createdAt)
    .setFooter({ text: `ID: ${deleted.id} • User ID: ${deleted.authorId}` });

  if (deleted.content) {
    embed.setDescription(clipped(deleted.content, 4096));
  } else if (deleted.attachments.length + deleted.stickers.length === 0) {
    embed.setDescription("*No text content*");
  }
  return { embed, messageURL };
}

async function addRepliedMessage(
  client: Client,
  embed: EmbedBuilder,
  repliesTo: NonNullable<DeletedMessage["repliesTo"]>,
): Promise<void> {
  try {
    const channel = DiscordUtilityService.getChannelById(
      client,
      repliesTo.channelId,
    ) as TextChannel | undefined;
    if (!channel?.messages) return;
    const replied = await channel.messages.fetch(repliesTo.messageId);
    embed.addFields({
      name: `↩️ Replying to ${replied.author?.tag || "Unknown User"}`,
      value: clipped(replied.content || "*No text content*", FIELD_LIMIT),
      inline: false,
    });
  } catch {
    // In a purge the message it answered is often gone too.
    embed.addFields({
      name: "↩️ Replying to",
      value: "*[Original message unavailable]*",
    });
  }
}

/** The lines that fit a field whole, for half a link is no link. */
function fitField(lines: string[]): string {
  for (let count = lines.length; count > 1; count--) {
    const rest = lines.length - count;
    const more = rest > 0 ? [`… and ${rest} more`] : [];
    const text = [...lines.slice(0, count), ...more].join("\n");
    if (text.length <= FIELD_LIMIT) return text;
  }
  return clipped(lines[0], FIELD_LIMIT);
}

/** Lists the attachments; returns embeds for the images past the first. */
function addAttachments(
  embed: EmbedBuilder,
  attachments: DeletedAttachment[],
  messageURL: string,
): EmbedBuilder[] {
  if (attachments.length === 0) return [];
  const lines = attachments.map((attachment, index) => {
    const size = (attachment.size / 1024).toFixed(2);
    const type = attachment.contentType || "unknown";
    return `**${index + 1}.** [${attachment.name}](${attachment.url}) • ${size} KB • ${type}`;
  });
  embed.addFields({
    name: `📎 Attachments (${attachments.length})`,
    value: fitField(lines),
    inline: false,
  });

  // Display images (up to 4 total - 1 main + 3 additional)
  const [first, ...others] = attachments.filter((attachment) =>
    attachment.contentType?.startsWith("image/"),
  );
  if (first) embed.setImage(first.url);
  return others
    .slice(0, 3)
    .map((image) => new EmbedBuilder().setURL(messageURL).setImage(image.url));
}

function addStickers(embed: EmbedBuilder, stickers: DeletedSticker[]): void {
  if (stickers.length === 0) return;
  embed.addFields({
    name: `🎴 Stickers (${stickers.length})`,
    value: fitField(
      stickers.map((sticker) => `**${sticker.name}** • [View](${sticker.url})`),
    ),
    inline: false,
  });
  // Show first sticker if no attachments were shown
  if (!embed.data.image && stickers[0].url) embed.setImage(stickers[0].url);
}

/**
 * Shorten the message's own words by what the whole entry is too long: the
 * other parts are bounded far below the limit.
 */
function fitToMessage(embed: EmbedBuilder): void {
  const { description = "" } = embed.data;
  const excess = embedLength(embed.data) - MESSAGE_EMBED_TEXT_LIMIT;
  if (excess > 0) {
    embed.setDescription(clipped(description, description.length - excess));
  }
}

async function post(client: Client, embeds: EmbedBuilder[]): Promise<void> {
  const channel = DiscordUtilityService.getChannelById(
    client,
    config.CHANNEL_ID_DELETED_MESSAGES || "",
  ) as TextChannel | undefined;
  if (!channel) return;
  try {
    await channel.send({ embeds });
  } catch (error: unknown) {
    console.error(`Failed to send deleted message log: ${errorMessage(error)}`);
  }
}

// ─── Bursts ─────────────────────────────────────────────────────

let allowance = ENTRY_ALLOWANCE;
let refilledAtMs = 0;
let summaryTimer: ReturnType<typeof setTimeout> | null = null;
/** Channel id → deletions counted since the last summary. */
const counted = new Map<string, number>();

function takeEntry(): boolean {
  const earned = Math.floor((Date.now() - refilledAtMs) / ENTRY_REFILL_MS);
  if (allowance + earned >= ENTRY_ALLOWANCE) {
    allowance = ENTRY_ALLOWANCE;
    refilledAtMs = Date.now();
  } else {
    allowance += earned;
    refilledAtMs += earned * ENTRY_REFILL_MS;
  }
  if (allowance === 0) return false;
  allowance--;
  return true;
}

async function postSummary(client: Client): Promise<void> {
  const total = [...counted.values()].reduce((sum, count) => sum + count, 0);
  const lines = [...counted].map(
    ([channelId, count]) =>
      `**#${DiscordUtilityService.getChannelName(client, channelId)}** • ${count}`,
  );
  counted.clear();
  await post(client, [
    new EmbedBuilder()
      .setTitle(`🗑️ ${total} more deleted message${total === 1 ? "" : "s"}`)
      .setDescription(clipped(lines.join("\n"), 4096))
      .setColor(DELETED_COLOR)
      .setTimestamp(new Date()),
  ]);
}

const DeletedMessageAudit = {
  /** Report deletions as a number in the next summary. */
  reportCount(client: Client, channelId: string, count: number): void {
    counted.set(channelId, (counted.get(channelId) ?? 0) + count);
    if (summaryTimer) return;
    summaryTimer = setTimeout(() => {
      summaryTimer = null;
      void postSummary(client);
    }, SUMMARY_DELAY_MS);
    summaryTimer.unref?.();
  },

  /** Report one deleted message in full, or count it in a burst. */
  async report(client: Client, deleted: DeletedMessage): Promise<void> {
    if (deleted.authorIsBot || !deleted.name) return;
    if (!takeEntry()) {
      DeletedMessageAudit.reportCount(client, deleted.channelId, 1);
      return;
    }
    const { embed, messageURL } = buildMainEmbed(client, deleted);
    if (deleted.repliesTo) {
      await addRepliedMessage(client, embed, deleted.repliesTo);
    }
    const images = addAttachments(embed, deleted.attachments, messageURL);
    addStickers(embed, deleted.stickers);
    fitToMessage(embed);
    await post(client, [embed, ...images]);
  },
};

export default DeletedMessageAudit;
