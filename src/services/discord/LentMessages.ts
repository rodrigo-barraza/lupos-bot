// ============================================================
// LentMessages — messages someone showed Lupos with "Show Lupos"
// ============================================================
// Without the MessageContent intent Discord blanks the content,
// attachments and embeds of every message that doesn't @-mention
// Lupos, over the gateway and over REST alike, so a reply to such a
// message reaches him with nothing to read. The one exemption Discord
// grants is a message context-menu command: its interaction carries
// the target message in full. "Show Lupos" (commands/context) lends
// that copy here, and a turn reads it in place of the blank one.
//
// A turn reads a CLONE of the blank message with the lent fields set
// on it; discord.js's cache keeps Discord's blank original, so nothing
// that writes from the cache (MessageArchive) ever stores lent text.
// Lends live in memory for LEND_TTL_MS and a restart forgets them.
// ============================================================

import { Collection } from "discord.js";
import type { Attachment, Embed, Message } from "discord.js";

import { isAnswerBy } from "#root/services/discord/Addressee.ts";
import { hasContent } from "#root/services/discord/MessageWords.ts";
import { isMessageContentWithheld } from "#root/wrappers/DiscordWrapper.ts";

/** How long a shown message stays readable to Lupos. */
export const LEND_TTL_MS = 24 * 60 * 60 * 1000;
/** Beyond this many lends the oldest are dropped. */
const MAX_LENDS = 500;

interface Lend {
  content: string;
  attachments: Attachment[];
  embeds: Embed[];
  poll: Message["poll"];
  /** These two are for the content filter. */
  components: Message["components"];
  messageSnapshots: Message["messageSnapshots"];
  /** The message's edit stamp when it was shown; a later edit makes the lend stale. */
  editedTimestamp: number | null;
  lentAtMs: number;
}

const lends = new Map<string, Lend>();

function liveLend(messageId: string, nowMs: number): Lend | null {
  const lend = lends.get(messageId);
  if (!lend) return null;
  if (nowMs - lend.lentAtMs > LEND_TTL_MS) {
    lends.delete(messageId);
    return null;
  }
  return lend;
}

/**
 * Keep what Discord sent with a "Show Lupos" interaction. Returns false
 * when the message holds nothing to lend (no text, files, embeds, components, poll or forward).
 */
export function lendMessage(
  message: Message,
  nowMs: number = Date.now(),
): boolean {
  const attachments = [...(message.attachments?.values() ?? [])];
  const embeds = [...(message.embeds ?? [])];
  const poll = message.poll ?? null;
  if (!hasContent(message)) return false;
  // Re-showing a message moves it to the newest end of the eviction order.
  lends.delete(message.id);
  lends.set(message.id, {
    content: message.content ?? "",
    attachments,
    embeds,
    poll,
    components: [...(message.components ?? [])],
    messageSnapshots: new Collection(message.messageSnapshots ?? []),
    editedTimestamp: message.editedTimestamp ?? null,
    lentAtMs: nowMs,
  });
  while (lends.size > MAX_LENDS) {
    lends.delete(lends.keys().next().value as string);
  }
  return true;
}

/**
 * The message as Lupos may read it: a copy carrying the lent content when
 * Discord withheld its own and someone showed it to him, else the message.
 */
export function withLentContent(message: Message, nowMs?: number): Message;
export function withLentContent(
  message: Message | null | undefined,
  nowMs?: number,
): Message | null | undefined;
export function withLentContent(
  message: Message | null | undefined,
  nowMs: number = Date.now(),
): Message | null | undefined {
  if (!message || lends.size === 0) return message;
  // The update event may not have come yet, or was missed.
  forgetLendIfEdited(message.id, message.editedTimestamp ?? null);
  const lend = liveLend(message.id, nowMs);
  if (!lend || !isMessageContentWithheld(message)) return message;
  // The same shallow clone discord.js's own _clone makes: getters such as
  // cleanContent, channel and member still resolve, against the copy.
  const lent = Object.assign(Object.create(message), message) as Message;
  lent.content = lend.content;
  lent.attachments = new Collection(
    lend.attachments.map((attachment) => [attachment.id, attachment]),
  );
  lent.embeds = [...lend.embeds];
  lent.poll = lend.poll;
  lent.components = [...lend.components];
  lent.messageSnapshots = lend.messageSnapshots;
  return lent;
}

/** Swap every lent message in a fetched history for its readable copy. */
export function applyLends(
  messages: Collection<string, Message>,
  nowMs: number = Date.now(),
): void {
  if (lends.size === 0) return;
  for (const messageId of [...lends.keys()]) {
    const message = messages.get(messageId);
    if (message) messages.set(messageId, withLentContent(message, nowMs));
  }
}

/** A deleted message's lend goes with it. */
export function forgetLend(messageId: string): void {
  lends.delete(messageId);
}

/** An edit after the message was shown makes its lent copy stale. */
export function forgetLendIfEdited(
  messageId: string,
  editedTimestamp: number | null,
): void {
  const lend = lends.get(messageId);
  if (
    lend &&
    editedTimestamp !== null &&
    editedTimestamp !== lend.editedTimestamp
  ) {
    lends.delete(messageId);
  }
}

/** How long after asking about a message "Show Lupos" takes the ask up again. */
export const SHOWN_ASK_WINDOW_MS = 15 * 60 * 1000;

/**
 * The asker's latest ask about a message they just showed Lupos — a reply
 * to it that @-mentions him, sent in the last SHOWN_ASK_WINDOW_MS — when
 * he has already answered it (blind). Null when there is none, or when his
 * answer hasn't been posted yet: that turn is still queued or streaming.
 */
export function findAnsweredAsk(
  messages: Iterable<Message>,
  {
    shownId,
    askerId,
    luposId,
    nowMs = Date.now(),
  }: { shownId: string; askerId: string; luposId: string; nowMs?: number },
): Message | null {
  const recent = [...messages];
  const asks = recent
    .filter(
      (candidate) =>
        candidate.author?.id === askerId &&
        candidate.reference?.messageId === shownId &&
        nowMs - candidate.createdTimestamp <= SHOWN_ASK_WINDOW_MS &&
        candidate.mentions?.users?.has(luposId),
    )
    .sort((a, b) => b.createdTimestamp - a.createdTimestamp);
  const ask = asks[0];
  if (!ask) return null;
  const answered = recent.some((candidate) =>
    isAnswerBy(candidate, luposId, ask.id),
  );
  return answered ? ask : null;
}

/** Test hook. */
export function clearLends(): void {
  lends.clear();
}
