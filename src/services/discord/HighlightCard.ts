// ============================================================
// HighlightCard — what a #highlights post says about a message
// ============================================================
// Counts who reacted with what, and lays the message, the one it answers
// and their pictures out as embeds. Posting is ReactionHighlights' job.
// ============================================================

import {
  AttachmentFlags,
  DiscordAPIError,
  EmbedBuilder,
  MessageReferenceType,
  RESTJSONErrorCodes,
  ReactionType,
  StickerFormatType,
  embedLength,
  escapeMarkdown,
} from "discord.js";
import type {
  Attachment,
  Client,
  Message,
  MessageReaction,
  TextChannel,
  User,
} from "discord.js";
import { replyChunks } from "#root/services/DiscordUtilityService.ts";
import {
  mayBeRepeated,
  threadParentId,
} from "#root/services/discord/ChannelVisibility.ts";
import { isGone } from "#root/services/discord/ReadErrors.ts";

// Discord's limits on embeds.
const FIELD_LIMIT = 1024;
const MESSAGE_EMBEDS_LIMIT = 6000;
/** Embeds with one url are shown as one, their pictures as a gallery. */
const GALLERY_LIMIT = 4;

const REACTION_USERS_PAGE = 100;

// ─── Reactions ──────────────────────────────────────────────────

/** Bots are left out of both counts: they react as part of their work. */
export interface ReactionTally {
  /** Different people who reacted, whatever they reacted with. */
  people: number;
  /** How many people used each emoji, most used first. */
  emojis: { text: string; imageUrl: string | null; count: number }[];
}

async function fetchReactors(
  reaction: MessageReaction,
  type: ReactionType,
): Promise<User[]> {
  const reactors: User[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await reaction.users.fetch({
      type,
      limit: REACTION_USERS_PAGE,
      after,
    });
    reactors.push(...page.values());
    after = page.lastKey();
    if (page.size < REACTION_USERS_PAGE) return reactors;
  }
}

/**
 * Everyone who reacted with this emoji, bots and super reactions included.
 * The cache knows only those who did since the message entered it, so
 * after a restart Discord is asked. A partial user may be a bot.
 */
export async function reactorsOf(reaction: MessageReaction): Promise<User[]> {
  const known = [...reaction.users.cache.values()];
  if (known.length === reaction.count && !known.some((user) => user.partial)) {
    return known;
  }
  const normal = await fetchReactors(reaction, ReactionType.Normal);
  const burst = reaction.countDetails.burst
    ? await fetchReactors(reaction, ReactionType.Super)
    : [];
  return [...normal, ...burst];
}

function describeEmoji({ emoji }: MessageReaction) {
  if (!emoji.id) return { text: emoji.name ?? "", imageUrl: null };
  const extension = emoji.animated ? "gif" : "png";
  return {
    text: `<${emoji.animated ? "a" : ""}:${emoji.name ?? "_"}:${emoji.id}>`,
    imageUrl: `https://cdn.discordapp.com/emojis/${emoji.id}.${extension}`,
  };
}

/** Counts the message's reactions as they are now, removed ones gone. */
export async function tallyReactions(message: Message): Promise<ReactionTally> {
  const people = new Set<string>();
  const emojis: ReactionTally["emojis"] = [];
  for (const reaction of message.reactions.cache.values()) {
    let reactors: User[];
    try {
      reactors = await reactorsOf(reaction);
    } catch (error: unknown) {
      // The last one took it back in the meantime.
      if (
        error instanceof DiscordAPIError &&
        error.code === RESTJSONErrorCodes.UnknownEmoji
      ) {
        continue;
      }
      throw error;
    }
    const members = reactors.filter((user) => !user.bot);
    const ids = new Set(members.map((user) => user.id));
    for (const id of ids) people.add(id);
    if (ids.size === 0) continue;
    emojis.push({ ...describeEmoji(reaction), count: ids.size });
  }
  emojis.sort((first, second) => second.count - first.count);
  return { people: people.size, emojis };
}

/** Each emoji with its count, then a line with how many people reacted. */
function describeTally({ people, emojis }: ReactionTally): string {
  const summary = `${people} ${people === 1 ? "person" : "people"} reacted`;
  if (emojis.length === 0) return summary;
  let line = "";
  for (const [index, { text, count }] of emojis.entries()) {
    const next = `${line}${line && "  "}${text} ${count}`;
    const rest = `  +${emojis.length - index} more`;
    if (next.length + rest.length + summary.length >= FIELD_LIMIT) {
      line += rest;
      break;
    }
    line = next;
  }
  return `${line}\n${summary}`;
}

// ─── Pictures and other media ───────────────────────────────────

type MediaSource = Pick<Message, "attachments" | "stickers">;

interface CardMedia {
  pictures: string[];
  /** Everything an embed cannot show, as links to the message. */
  links: string[];
}

const EXTENSIONS = {
  image: /\.(png|jpe?g|gif|webp|avif)$/i,
  video: /\.(mp4|mov|webm|mkv|m4v|avi)$/i,
  audio: /\.(ogg|mp3|wav|flac|m4a)$/i,
};
type LinkedKind = "spoiler" | "video" | "audio" | "file";

const LINK_LABELS: Record<LinkedKind, [string, string]> = {
  spoiler: ["See the spoiler picture", "spoiler pictures"],
  video: ["Watch the video", "videos"],
  audio: ["Listen to the recording", "recordings"],
  file: ["Open the file", "files"],
};

function mediaKind(attachment: Attachment): "image" | LinkedKind {
  const { contentType, name } = attachment;
  const kinds = Object.keys(EXTENSIONS) as (keyof typeof EXTENSIONS)[];
  const kind = kinds.find((candidate) =>
    contentType
      ? contentType.startsWith(`${candidate}/`)
      : EXTENSIONS[candidate].test(name),
  );
  const { spoiler, flags } = attachment;
  const isSpoiler = spoiler || flags.has(AttachmentFlags.IsSpoiler);
  // An embed cannot blur a picture.
  return kind === "image" && isSpoiler ? "spoiler" : (kind ?? "file");
}

function collectMedia(source: MediaSource, sourceUrl: string): CardMedia {
  const pictures: string[] = [];
  const links: string[] = [];
  const counts = { spoiler: 0, video: 0, audio: 0, file: 0 };
  for (const attachment of source.attachments.values()) {
    const kind = mediaKind(attachment);
    if (kind === "image") pictures.push(attachment.url);
    else counts[kind]++;
  }
  for (const sticker of source.stickers.values()) {
    // A Lottie sticker is an animation script, not a picture.
    if (sticker.format !== StickerFormatType.Lottie) pictures.push(sticker.url);
    else links.push(`Sticker: ${escapeMarkdown(sticker.name)}`);
  }
  for (const kind of Object.keys(LINK_LABELS) as LinkedKind[]) {
    const [one, many] = LINK_LABELS[kind];
    const count = counts[kind];
    if (count === 1) links.push(`[${one}](${sourceUrl})`);
    if (count > 1) links.push(`[See the ${count} ${many}](${sourceUrl})`);
  }
  if (pictures.length > GALLERY_LIMIT) {
    links.push(`[See all ${pictures.length} pictures](${sourceUrl})`);
  }
  return { pictures, links };
}

// ─── The message it answers ─────────────────────────────────────

export interface HighlightQuote extends MediaSource {
  label: string;
  content: string | null;
  url: string;
  /** The message quoted; null for a forward, which holds its own copy. */
  source: {
    messageId: string;
    channelId: string;
    parentChannelId: string | null;
  } | null;
}

/**
 * The message this one answers or forwards, or null when there is none to
 * show: it was deleted, is a notice Discord wrote, or stands in a channel
 * whose messages may not be repeated. A highlight is posted without it.
 */
export async function readQuote(
  client: Client,
  message: Message,
): Promise<HighlightQuote | null> {
  const { reference } = message;
  if (!reference?.messageId) return null;
  if (reference.type === MessageReferenceType.Forward) {
    // The forwarder already showed this text here; its source may be private.
    const snapshot = message.messageSnapshots.first();
    if (!snapshot) return null;
    const { content, attachments, stickers } = snapshot;
    const media = { attachments, stickers };
    const label = "Forwarded";
    return { label, content, ...media, url: message.url, source: null };
  }

  const channel = client.channels.cache.get(reference.channelId);
  if (!channel || !(await mayBeRepeated(channel))) return null;
  try {
    const parent = await (channel as TextChannel).messages.fetch(
      reference.messageId,
    );
    if (parent.system) return null;
    const { content, attachments, stickers, url } = parent;
    const source = {
      messageId: parent.id,
      channelId: channel.id,
      parentChannelId: threadParentId(channel),
    };
    const label = "Replying To";
    return { label, content, attachments, stickers, url, source };
  } catch (error: unknown) {
    if (!isGone(error)) {
      console.warn(
        `[HighlightCard] Posting ${message.id} without the message it answers: ${(error as Error).message}`,
      );
    }
    return null;
  }
}

// ─── The card ───────────────────────────────────────────────────

export interface HighlightCardParts {
  message: Message;
  authorName: string;
  avatarUrl: string;
  tally: ReactionTally;
  quote: HighlightQuote | null;
  /** The animation behind a Tenor link in the message, if any. */
  tenorImage: string | null;
}

/** Room for less than this is not worth a quote. */
const SHORTEST_QUOTE = 40;

/** Cut like a long reply, so that no ||spoiler|| is left open. */
function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${replyChunks(text, limit - 1)[0]}…`;
}

/** The message's own media, or, when it has none, the quoted message's. */
function cardMedia(parts: HighlightCardParts): CardMedia {
  const { message, quote, tenorImage } = parts;
  const own = collectMedia(message, message.url);
  if (own.pictures.length === 0 && tenorImage) own.pictures.push(tenorImage);
  if (own.pictures.length > 0 || own.links.length > 0 || !quote) return own;
  return collectMedia(quote, quote.url);
}

export function buildHighlightEmbeds(
  parts: HighlightCardParts,
): EmbedBuilder[] {
  const { message, authorName, avatarUrl, tally, quote } = parts;
  const { pictures, links } = cardMedia(parts);

  const card = new EmbedBuilder()
    .setTitle(`#${(message.channel as TextChannel).name}`)
    .setURL(message.url)
    .setAuthor({
      name: authorName,
      iconURL: avatarUrl || undefined,
      url: message.url,
    })
    .setDescription(message.content || null)
    .setThumbnail(tally.emojis[0]?.imageUrl ?? null)
    .setImage(pictures[0] ?? null)
    .setTimestamp(new Date(message.createdTimestamp))
    .setFooter({
      text: message.guild?.name ?? "Highlights",
      iconURL:
        "https://cdn.discordapp.com/icons/609471635308937237/cfeccc9c5372c8ae8130b184fd1c5346.png?size=256",
    });
  if (links.length > 0) {
    card.addFields({ name: "Attachments", value: links.join("\n") });
  }
  card.addFields({ name: "Reactions", value: describeTally(tally) });

  if (quote?.content) {
    const room =
      MESSAGE_EMBEDS_LIMIT - embedLength(card.data) - quote.label.length;
    if (room >= SHORTEST_QUOTE) {
      const value = clip(quote.content, Math.min(FIELD_LIMIT, room));
      card.spliceFields(0, 0, { name: quote.label, value });
    }
  }

  const gallery = pictures
    .slice(1, GALLERY_LIMIT)
    .map((picture) => new EmbedBuilder().setURL(message.url).setImage(picture));
  return [card, ...gallery];
}
