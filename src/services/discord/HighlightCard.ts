// ============================================================
// HighlightCard — what a #highlights post says about a message
// ============================================================
// Counts who reacted with what, and lays the message, the one it answers
// and their pictures out as embeds. Posting is ReactionHighlights' job.
// ============================================================

import { EMBED_DESCRIPTION_LIMIT, WOLF_PURPLE } from "#root/constants.ts";
import {
  ActionRowBuilder,
  AttachmentFlags,
  ButtonBuilder,
  ButtonStyle,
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
  Embed,
  Message,
  MessageReaction,
  MessageSnapshot,
  TextChannel,
  User,
} from "discord.js";
import {
  mayBeRepeated,
  threadParentId,
} from "#root/services/discord/ChannelVisibility.ts";
import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import { isGone } from "#root/services/discord/ReadErrors.ts";
import { clipped } from "#root/services/discord/ReplyChunks.ts";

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
  emojis: { text: string; count: number }[];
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

function describeEmoji({ emoji }: MessageReaction): string {
  if (!emoji.id) return emoji.name ?? "";
  return `<${emoji.animated ? "a" : ""}:${emoji.name ?? "_"}:${emoji.id}>`;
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
    emojis.push({ text: describeEmoji(reaction), count: ids.size });
  }
  emojis.sort((first, second) => second.count - first.count);
  return { people: people.size, emojis };
}

/** How many people reacted, over each emoji with its count. */
function describeTally({ people, emojis }: ReactionTally) {
  const name = `${people} ${people === 1 ? "person" : "people"} reacted`;
  let value = "";
  for (const [index, { text, count }] of emojis.entries()) {
    const next = `${value}${value && "  "}${text} ${count}`;
    const rest = `  +${emojis.length - index} more`;
    if (next.length + rest.length > FIELD_LIMIT) {
      value += rest;
      break;
    }
    value = next;
  }
  // Discord takes no field without a value.
  return { name, value: value || "\u200b" };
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

/** What is attached to this message, and the pictures of its embeds. */
function collectMedia(
  source: MediaSource,
  sourceUrl: string,
  embedded: string[],
): CardMedia {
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
  pictures.push(...embedded);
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
  /** Whom it answers; null for a forward. */
  authorName: string | null;
  content: string;
  embedPictures: string[];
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
    const { attachments, stickers } = snapshot;
    const media = {
      attachments,
      stickers,
      embedPictures: embedPictures(snapshot),
    };
    const content = wordsOf(snapshot);
    const { url } = message;
    return { authorName: null, content, ...media, url, source: null };
  }

  const channel = client.channels.cache.get(reference.channelId);
  if (!channel || !(await mayBeRepeated(channel))) return null;
  try {
    const parent = await (channel as TextChannel).messages.fetch(
      reference.messageId,
    );
    if (parent.system) return null;
    const { attachments, stickers, url } = parent;
    const source = {
      messageId: parent.id,
      channelId: channel.id,
      parentChannelId: threadParentId(channel),
    };
    const authorName =
      DiscordUtilityService.getDisplayNameFromUserOrMember({
        member: parent.member ?? undefined,
        user: parent.author,
      }) || "someone";
    return {
      authorName,
      content: wordsOf(parent),
      attachments,
      stickers,
      embedPictures: embedPictures(parent),
      url,
      source,
    };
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

/** What it answers is there to be recognised, not to be read in full. */
const LONGEST_QUOTE = 300;
/** Room for less than this is not worth a quote. */
const SHORTEST_QUOTE = 40;

/**
 * What the message answers, small, in one line above it; or, small, that it
 * is a forward, above the text forwarded. Empty without either, or without
 * room.
 */
function describeQuote(quote: HighlightQuote | null, room: number): string {
  if (!quote) return "";
  const { authorName, content } = quote;
  if (authorName === null) {
    const line = "-# Forwarded\n";
    return line + clipped(content, room - line.length);
  }
  if (!content) return "";
  const line = `-# Replying to ${escapeMarkdown(authorName)}: `;
  const space = Math.min(LONGEST_QUOTE, room - line.length - 1);
  if (space < SHORTEST_QUOTE) return "";
  return `${line}${clipped(content.replace(/\s+/g, " ").trim(), space)}\n`;
}

/** A message, or the copy of one that a forward carries, which names no author. */
type Written = Pick<
  Message | MessageSnapshot,
  "author" | "content" | "embeds" | "poll"
>;

/** A poll's question, and its answers below it; empty without a poll. */
function describePoll({ poll }: Written): string {
  if (!poll) return "";
  const answers = poll.answers.map(
    ({ emoji, text }) =>
      `- ${[emoji?.toString(), escapeMarkdown(text ?? "")].filter(Boolean).join(" ")}`,
  );
  return [`**${escapeMarkdown(poll.question.text ?? "")}**`, ...answers].join(
    "\n",
  );
}

/**
 * The embeds that are part of what was said. Only bots write those, always of
 * type "rich": below a member's own words an embed is a preview of their link.
 * A forward does not say whose words it carries, but a preview has the address
 * that stands in them.
 */
function writtenEmbeds({ author, content, embeds }: Written): Embed[] {
  if (content && author && !author.bot) return [];
  return embeds.filter(({ data, url }) => {
    const isPreview = !author && url && content?.includes(url);
    return (data.type ?? "rich") === "rich" && !isPreview;
  });
}

function describeEmbeds(written: Written): string {
  return writtenEmbeds(written)
    .flatMap(({ author, title, description, fields, footer }) => [
      author && `**${escapeMarkdown(author.name)}**`,
      title && `**${title}**`,
      description,
      ...fields.map(({ name, value }) => `**${name}**\n${value}`),
      footer && `-# ${escapeMarkdown(footer.text)}`,
    ])
    .filter(Boolean)
    .join("\n");
}

/** All that a message says: its text, its poll and its embeds. */
function wordsOf(written: Written): string {
  return [written.content, describePoll(written), describeEmbeds(written)]
    .filter(Boolean)
    .join("\n");
}

/** The pictures of those embeds. */
function embedPictures(written: Written): string[] {
  return writtenEmbeds(written)
    .map(({ image, thumbnail }) => (image ?? thumbnail)?.url)
    .filter((url) => url !== undefined);
}

/** Whether a card has anything of the message's own to show. */
export function showsSomething(message: Message): boolean {
  const { attachments, stickers, messageSnapshots } = message;
  const media = attachments.size + stickers.size + messageSnapshots.size;
  return wordsOf(message) !== "" || media + embedPictures(message).length > 0;
}

/** The message's own media, or, when it has none, the quoted message's. */
function cardMedia(parts: HighlightCardParts): CardMedia {
  const { message, quote, tenorImage } = parts;
  const own = collectMedia(message, message.url, embedPictures(message));
  if (own.pictures.length === 0 && tenorImage) own.pictures.push(tenorImage);
  if (own.pictures.length > 0 || own.links.length > 0 || !quote) return own;
  return collectMedia(quote, quote.url, quote.embedPictures);
}

function buildEmbeds(parts: HighlightCardParts): EmbedBuilder[] {
  const { message, authorName, avatarUrl, tally, quote } = parts;
  const { pictures, links } = cardMedia(parts);

  const card = new EmbedBuilder()
    .setColor(WOLF_PURPLE)
    .setURL(message.url)
    .setAuthor({
      name: authorName,
      iconURL: avatarUrl || undefined,
      url: message.url,
    })
    .setImage(pictures[0] ?? null)
    .setTimestamp(new Date(message.createdTimestamp))
    .setFooter({ text: `#${(message.channel as TextChannel).name}` });
  if (links.length > 0) {
    card.addFields({ name: "Attachments", value: links.join("\n") });
  }
  card.addFields(describeTally(tally));

  const room = Math.min(
    EMBED_DESCRIPTION_LIMIT,
    MESSAGE_EMBEDS_LIMIT - embedLength(card.data),
  );
  const content = clipped(wordsOf(message), room);
  const quoted = describeQuote(quote, room - content.length);
  card.setDescription(`${quoted}${content}`.trim() || null);

  const gallery = pictures
    .slice(1, GALLERY_LIMIT)
    .map((picture) => new EmbedBuilder().setURL(message.url).setImage(picture));
  return [card, ...gallery];
}

/** A card as it is sent, or put in the place of an earlier one. */
export function buildHighlightCard(parts: HighlightCardParts) {
  const jump = new ButtonBuilder()
    .setLabel("Jump to message")
    .setStyle(ButtonStyle.Link)
    .setURL(parts.message.url);
  return {
    embeds: buildEmbeds(parts),
    components: [new ActionRowBuilder<ButtonBuilder>().addComponents(jump)],
  };
}
export type HighlightCard = ReturnType<typeof buildHighlightCard>;
