// ============================================================
// HighlightCard — what a #highlights post says about a message
// ============================================================
// Counts who reacted with what, and lays the message, the one it answers
// and their pictures out as embeds. Posting is ReactionHighlights' job.
// ============================================================

import {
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
} from "discord.js";
import { isReadableByEveryone } from "#root/services/discord/ChannelVisibility.ts";

// Discord's limits on embeds.
const FIELD_LIMIT = 1024;
const MESSAGE_EMBEDS_LIMIT = 6000;
/** Embeds with one url are shown as one, their pictures as a gallery. */
const GALLERY_LIMIT = 4;

const REACTION_USERS_PAGE = 100;

// ─── Reactions ──────────────────────────────────────────────────

export interface ReactionTally {
  /** Different people who reacted, whatever they reacted with. */
  people: number;
  /** Most used first. */
  emojis: { text: string; imageUrl: string | null; count: number }[];
}

async function fetchReactorIds(
  reaction: MessageReaction,
  type: ReactionType,
): Promise<string[]> {
  const ids: string[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await reaction.users.fetch({
      type,
      limit: REACTION_USERS_PAGE,
      after,
    });
    ids.push(...page.keys());
    after = page.lastKey();
    if (page.size < REACTION_USERS_PAGE) return ids;
  }
}

/**
 * Who reacted with this emoji. The cache knows only those who did since
 * the message entered it, so after a restart Discord is asked.
 */
async function reactorIds(reaction: MessageReaction): Promise<string[]> {
  const known = reaction.users.cache;
  if (known.size === reaction.count) return [...known.keys()];
  const normal = await fetchReactorIds(reaction, ReactionType.Normal);
  const burst = reaction.countDetails.burst
    ? await fetchReactorIds(reaction, ReactionType.Super)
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
    let ids: string[];
    try {
      ids = await reactorIds(reaction);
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
    for (const id of ids) people.add(id);
    const count = reaction.count ?? ids.length;
    if (count > 0) emojis.push({ ...describeEmoji(reaction), count });
  }
  emojis.sort((first, second) => second.count - first.count);
  return { people: people.size, emojis };
}

/** Each emoji with its count, then a line with how many people reacted. */
function describeTally({ people, emojis }: ReactionTally): string {
  const summary = `\n${people} ${people === 1 ? "person" : "people"} reacted`;
  let line = "";
  for (const [index, { text, count }] of emojis.entries()) {
    const next = `${line}${line && "  "}${text} ${count}`;
    const rest = `  +${emojis.length - index} more`;
    if (next.length + rest.length + summary.length > FIELD_LIMIT) {
      return line + rest + summary;
    }
    line = next;
  }
  return line + summary;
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
type MediaKind = keyof typeof EXTENSIONS | "file";

const LINK_LABELS: Record<Exclude<MediaKind, "image">, [string, string]> = {
  video: ["Watch the video", "videos"],
  audio: ["Listen to the recording", "recordings"],
  file: ["Open the file", "files"],
};

function mediaKind({ contentType, name }: Attachment): MediaKind {
  const kinds = Object.keys(EXTENSIONS) as (keyof typeof EXTENSIONS)[];
  return (
    kinds.find((kind) =>
      contentType
        ? contentType.startsWith(`${kind}/`)
        : EXTENSIONS[kind].test(name),
    ) ?? "file"
  );
}

function collectMedia(source: MediaSource, sourceUrl: string): CardMedia {
  const pictures: string[] = [];
  const links: string[] = [];
  const counts = { video: 0, audio: 0, file: 0 };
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
  for (const kind of ["video", "audio", "file"] as const) {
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
}

/**
 * The message this one answers or forwards, or null when there is none to
 * show: it was deleted, cannot be read, or stands in a channel not
 * everyone can read. A highlight is posted without it then.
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
    const label = "Forwarded";
    return { label, content, attachments, stickers, url: message.url };
  }

  const channel = client.channels.cache.get(reference.channelId);
  if (!isReadableByEveryone(channel)) return null;
  try {
    const { content, attachments, stickers, url } = await (
      channel as TextChannel
    ).messages.fetch(reference.messageId);
    return { label: "Replying To", content, attachments, stickers, url };
  } catch (error: unknown) {
    console.warn(
      `[HighlightCard] Posting ${message.id} without the message it answers: ${(error as Error).message}`,
    );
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

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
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
    const value = clip(quote.content, Math.min(FIELD_LIMIT, room));
    card.spliceFields(0, 0, { name: quote.label, value });
  }

  const gallery = pictures
    .slice(1, GALLERY_LIMIT)
    .map((picture) => new EmbedBuilder().setURL(message.url).setImage(picture));
  return [card, ...gallery];
}
