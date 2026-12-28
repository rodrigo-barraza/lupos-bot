// ============================================================
// TurnSteering — fold a follow-up into the agent turn that is running
// ============================================================
// Round-2 contract §4. Replies drain through one serial queue, so a
// follow-up ("oh and also…") sent while Lupos is still answering used to
// wait behind that turn and get a second, separate reply. Now, while a
// turn for (channel C, author A) is streaming and Prism has sent its
// conversation id, a NEW addressed message by A in C is handed to that
// turn through Prism's steering mailbox (POST /agent/input) instead:
//   - 200 ⇒ folded: Lupos reacts 👀 once and posts nothing else for it —
//     the turn's reply answers both;
//   - 409 / any error ⇒ queued as its own turn, exactly as before.
// Only the same author, the same channel and the same turn; never a
// message that reached Lupos on the ambient path, never an ambient turn
// (it may end in silence), and never a turn that has already produced
// its reply (the stream's `done` closes it).
//
// A fold Prism took but the turn did not act on — acknowledged only as
// the turn ended (`turn_end`), never acknowledged, or its turn failed,
// was abandoned, or never got its reply posted — is handed back by
// settle() to be queued as its own turn: 👀 never means "ignored".
// One deleted by its author is taken back out of the turn, which may run
// again for it (AgentTurn): the folds stay with the turn, while what a run
// read and did is read off that run's own events.
// ============================================================

import { isContextAsk } from "#root/services/discord/ContextAsk.ts";
import { MessageType, type Message } from "discord.js";

import {
  answeredInputs,
  readInputs,
  withoutAnswersTo,
} from "#root/services/AgentTurnEvents.ts";
import PrismService, { conversationIdOf } from "#root/services/PrismService.ts";
import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import type { ChatMessage } from "#root/services/AIService.ts";
import type { PrismSseEvent } from "#root/types/prism.ts";
import DiscordState from "#root/services/discord/DiscordState.ts";
import type { ReplyMode } from "#root/services/discord/Addressee.ts";
import {
  displayNameOf,
  embedPartsOf,
  quotedReplyOf,
} from "#root/services/discord/MessageBodyParts.ts";
import CensorService from "#root/services/CensorService.ts";
import { withLentContent } from "#root/services/discord/LentMessages.ts";
import {
  firstPictureOf,
  hasPicture,
} from "#root/services/discord/ReplyChainImages.ts";
import {
  buildDiscordMessageEnvelope,
  toIsoTime,
} from "#root/services/discord/MessageEnvelope.ts";
import type {
  AttachmentPart,
  ReplyToPart,
} from "#root/services/discord/MessageEnvelope.ts";

/** The one reaction a folded follow-up gets. */
export const FOLDED_REACTION = "👀";

/** How often a turn begins again for follow-ups that are deleted. */
const MOST_RESTARTS = 3;

// Tools that only look something up, by the verb they start with. Any other
// name, a new one included, counts as acting: a drawing, a reaction, a
// reminder or a role is there for people to see, and is not done twice.
const LOOKS_ONLY =
  /^(?:calculate|check|compare|count|describe|discover|enable|fetch|find|get|list|read|search|think)(?:_|$)/;

/** A follow-up handed to a running turn. */
export interface FoldedMessage {
  message: Message;
  replyMode: ReplyMode;
  /** What Prism was handed, as the conversation turn it stands for. */
  turn: ChatMessage;
  /** The pictures that go with it. */
  images?: string[];
  /** Settles with Prism's input id, or null when the turn didn't take it. */
  posted: Promise<string | null>;
  /** The settled value of `posted` (undefined while in flight). */
  inputId?: string | null;
  /** The message it quotes in full, when it replies to one. */
  quotedId?: string;
}

function keyOf(channelId: string, authorId: string): string {
  return `${channelId}:${authorId}`;
}

const activeTurns = new Map<string, SteerableTurn>();

/** Something people can see, which a second run would do again. */
function isAct(event: PrismSseEvent): boolean {
  return (
    event.type === "image" ||
    (event.type === "tool_execution" &&
      event.status === "calling" &&
      !LOOKS_ONLY.test(event.tool?.name ?? ""))
  );
}

/** One run of the turn's request. */
class TurnRun {
  /** Everything its stream has said so far. */
  readonly events: PrismSseEvent[] = [];
  /** The follow-ups (input ids) that were in the request from the start. */
  readonly carried: ReadonlySet<string>;
  readonly drop = new AbortController();

  constructor(carried: Iterable<string> = []) {
    this.carried = new Set(carried);
  }

  /** The follow-ups (input ids) the model has read. */
  get read(): Set<string> {
    return readInputs(this.events, this.carried);
  }

  /** Whether Prism has said what became of this follow-up. */
  hasHeardOf(inputId: string): boolean {
    return (
      this.carried.has(inputId) ||
      this.events.some(
        ({ type, id }) => type === "turn_input" && id === inputId,
      )
    );
  }
}

/** An addressed agent turn that follow-ups by its author may join. */
export class SteerableTurn {
  readonly channelId: string;
  readonly authorId: string;
  readonly triggerMessageId: string;
  /** Prism username the turn runs under (the trigger author's). */
  readonly username: string;
  /** Its reply reached Discord. */
  delivered = false;
  /**
   * A message one of its folds quotes was edited or deleted while the turn
   * ran: what the turn holds of it is stale, so the channel session must
   * not freeze it (PromptBuilder rebaselines instead of committing).
   */
  quoteChanged = false;
  folds: FoldedMessage[] = [];
  private run = new TurnRun();
  private restarts = 0;
  /** The follow-ups (input ids) its reply answers, once it is over. */
  private answered: ReadonlySet<string> = new Set();

  constructor(trigger: Message) {
    this.channelId = trigger.channelId;
    this.authorId = trigger.author.id;
    this.triggerMessageId = trigger.id;
    this.username = trigger.author?.username || "unknown";
  }

  /** The conversation Prism runs it in, once the stream has named it. */
  get conversationId(): string | null {
    for (const event of this.run.events) {
      const conversationId = conversationIdOf(event);
      if (conversationId) return conversationId;
    }
    return null;
  }

  /** Whether no follow-up may join it (any more). */
  get closed(): boolean {
    return activeTurns.get(keyOf(this.channelId, this.authorId)) !== this;
  }

  /** Accept follow-ups. */
  open(): void {
    activeTurns.set(keyOf(this.channelId, this.authorId), this);
  }

  /** Stop accepting follow-ups. Idempotent. */
  close(): void {
    if (this.closed) return;
    activeTurns.delete(keyOf(this.channelId, this.authorId));
  }

  /** Stop accepting follow-ups, and wait for those still on their way. */
  async seal(): Promise<void> {
    this.close();
    await Promise.all(
      this.folds.map(async (fold) => {
        fold.inputId = await fold.posted;
      }),
    );
  }

  /** Feed every /agent stream event of this turn through here. */
  observe(event: PrismSseEvent): void {
    this.run.events.push(event);
    // The reply exists — nothing may join it any more.
    if (event.type === "done") this.close();
  }

  /** Aborts when the run must be dropped for a deleted follow-up. */
  get dropped(): AbortSignal {
    return this.run.drop.signal;
  }

  /**
   * Whether a deleted follow-up is in what the model has read, or will be,
   * and the turn can still be run again without it.
   */
  mustStartOver(): boolean {
    const { run } = this;
    if (this.restarts >= MOST_RESTARTS || run.events.some(isAct)) return false;
    const { read } = run;
    return this.folds.some(
      ({ inputId, message }) =>
        !!inputId &&
        DiscordState.isMessageCancelled(message.id) &&
        (read.has(inputId) || (!this.closed && !run.hasHeardOf(inputId))),
    );
  }

  /** One of its folds was deleted, or was taken when it already had been. */
  reconsider(): void {
    if (this.mustStartOver()) {
      this.run.drop.abort(new Error("a follow-up was deleted"));
    }
  }

  /**
   * Begin a new run, once this one is sealed. The follow-ups that still
   * stand are in it from its start, and are returned for it; the others
   * leave the turn.
   */
  startOver(): FoldedMessage[] {
    this.restarts += 1;
    this.folds = this.folds.filter(
      ({ inputId, message }) =>
        inputId && !DiscordState.isMessageCancelled(message.id),
    );
    this.run = new TurnRun(this.folds.map(({ inputId }) => inputId!));
    this.open();
    return [...this.folds];
  }

  /**
   * The last run is over, broken off when `interrupted`. Returns what it
   * said and did without the answers only deleted follow-ups had asked for,
   * or null when there are none to leave out.
   */
  conclude(interrupted: boolean): PrismSseEvent[] | null {
    const { events, carried, read } = this.run;
    const deleted = new Set(
      this.folds
        .filter(({ message }) => DiscordState.isMessageCancelled(message.id))
        .map(({ inputId }) => inputId ?? "")
        .filter((inputId) => read.has(inputId)),
    );
    if (deleted.size) this.quoteChanged = true;
    const kept = withoutAnswersTo(events, deleted);
    this.answered = answeredInputs(kept, carried, interrupted);
    return kept.length < events.length ? kept : null;
  }

  /**
   * Folds the model answered in the reply it finished, as conversation turns
   * — the channel session freezes them ahead of the assistant turn, in
   * the order Discord shows them.
   */
  answeredFoldTurns(): { id: string; turn: ChatMessage; quotedId?: string }[] {
    return this.folds
      .filter(({ inputId }) => this.answered.has(inputId ?? ""))
      .map((fold) => ({
        id: fold.message.id,
        turn: fold.turn,
        ...(fold.quotedId && { quotedId: fold.quotedId }),
      }));
  }

  /** The follow-ups the model has read so far, but for the deleted ones. */
  readFollowUps(): Message[] {
    const { read } = this.run;
    return this.folds
      .filter(
        ({ inputId, message }) =>
          read.has(inputId ?? "") &&
          !DiscordState.isMessageCancelled(message.id),
      )
      .map(({ message }) => message);
  }

  /**
   * Close the turn, wait for any fold still being posted, and return the
   * folds Prism took but this turn's delivered reply did not answer —
   * the caller queues those as their own turns.
   */
  async settle(): Promise<FoldedMessage[]> {
    await this.seal();
    return this.folds.filter(
      ({ inputId }) =>
        inputId && !(this.delivered && this.answered.has(inputId)),
    );
  }
}

/**
 * Register the addressed turn about to run for this trigger. Ambient
 * turns are never registered — a turn that may end in [[pass]] must not
 * swallow a message someone addressed to him.
 */
export function openSteerableTurn(trigger: Message): SteerableTurn {
  const turn = new SteerableTurn(trigger);
  turn.open();
  return turn;
}

/** A message's attachments as envelope parts, and its image urls for vision. */
function attachmentPartsOf(message: Message): {
  attachments: AttachmentPart[];
  images: string[];
} {
  const attachments: AttachmentPart[] = [];
  const images: string[] = [];
  for (const attachment of message.attachments?.values() ?? []) {
    const contentType = attachment.contentType ?? "";
    const kind = contentType.startsWith("image/")
      ? "image"
      : contentType.startsWith("video/")
        ? "video"
        : contentType.startsWith("audio/")
          ? "audio"
          : "file";
    const url =
      kind === "image" ? attachment.url : attachment.proxyURL || attachment.url;
    if (kind === "image" && url) images.push(url);
    attachments.push({
      kind,
      ...(kind === "image"
        ? {}
        : { description: attachment.name || undefined }),
      ...(attachment.size
        ? { sizeMb: (attachment.size / 1024 / 1024).toFixed(2) }
        : {}),
      ...(url?.startsWith("http") ? { url } : {}),
    });
  }
  return { attachments, images };
}

/** The message a follow-up replies to, as the channel cache holds it. */
function cachedQuoteOf(message: Message): Message | undefined {
  const referenceId = message.reference?.messageId;
  if (!referenceId) return undefined;
  return message.channel?.messages?.cache?.get(referenceId);
}

/**
 * The message a follow-up replies to: the cache's copy at once, else one
 * fetch (undefined when it has none, or the message is gone).
 */
export async function quotedMessageOf(
  message: Message,
): Promise<Message | undefined> {
  if (!message.reference?.messageId) return undefined;
  return (
    cachedQuoteOf(message) ??
    (await message.fetchReference?.().catch(() => null)) ??
    undefined
  );
}

/**
 * What a follow-up replies to. A correction mid-turn ("@Lupos no, THIS
 * one") points at a message, usually one just posted: it rides along
 * quoted as the conversation quotes a reply (words, author, reactions,
 * the withheld marker, any content someone showed him), and its picture
 * (an upload, an embed's image, a sticker) goes to vision, so the running
 * turn knows what it is being pointed at instead of only an id.
 */
function replyToPartOf(
  message: Message,
  quoted: Message | undefined,
): { replyTo?: ReplyToPart; images: string[] } {
  const referenceId = message.reference?.messageId;
  if (!referenceId) return { images: [] };
  const lent = withLentContent(quoted);
  // Words the content gate would refuse never reach the turn, however the
  // quoted message was found: it stays an id.
  const quotedText = lent
    ? [
        lent.content,
        ...(lent.embeds ?? []).flatMap((embed) => [
          embed.author?.name,
          embed.title,
          embed.description,
          embed.footer?.text,
          ...(embed.fields ?? []).flatMap((f) => [f.name, f.value]),
        ]),
      ]
        .filter(Boolean)
        .join("\n")
    : "";
  const target =
    quotedText && CensorService.containsFlaggedWords(quotedText)
      ? undefined
      : lent;
  if (!target) {
    return {
      replyTo: { id: referenceId, authorId: message.mentions?.repliedUser?.id },
      images: [],
    };
  }
  const { attachments, images } = attachmentPartsOf(target);
  const sticker =
    target.stickers?.size === 1 ? target.stickers.first() : undefined;
  const stickerUrl = sticker?.url?.startsWith("http") ? sticker.url : undefined;
  // An upload is already in `images`; firstPictureOf adds an embed's
  // picture only when there is no upload (it would name the same file).
  const picture = images.length === 0 ? firstPictureOf(target) : null;
  return {
    replyTo: {
      ...quotedReplyOf(target, {
        attachments,
        ...(sticker && {
          sticker: {
            name: sticker.name,
            ...(stickerUrl && { url: stickerUrl }),
          },
        }),
      }),
      ...(target.embeds?.length ? { embeds: embedPartsOf(target) } : {}),
    },
    images: [
      ...new Set([
        ...images,
        ...(picture ? [picture] : []),
        ...(stickerUrl ? [stickerUrl] : []),
      ]),
    ],
  };
}

/**
 * The follow-up as Prism receives it: the same <discord-message> envelope
 * the conversation uses (so the model knows who said it and which id to
 * react to), plus its image attachments for vision, and those of the
 * message it replies to when the cache has it. No captioning or fetching
 * round trips — speed is the point.
 */
export function buildFoldInput(
  message: Message,
  quoted: Message | undefined = cachedQuoteOf(message),
): {
  text: string;
  images: string[];
  /** The message it quotes, which the channel session now depends on. */
  quotedId?: string;
} {
  const { attachments, images } = attachmentPartsOf(message);
  const reference = replyToPartOf(message, quoted);
  const sticker =
    message.stickers?.size === 1 ? message.stickers.first() : undefined;
  const text = buildDiscordMessageEnvelope({
    id: message.id,
    author: displayNameOf(message) || message.author.username,
    authorUsername: message.author.username,
    authorId: message.author.id,
    time: toIsoTime(message.createdTimestamp),
    ...(reference.replyTo && { replyTo: reference.replyTo }),
    content: message.content || undefined,
    attachments,
    ...(sticker && {
      sticker: {
        name: sticker.name,
        ...(sticker.url?.startsWith("http") ? { url: sticker.url } : {}),
      },
    }),
  });
  return {
    text,
    images: [...images, ...reference.images],
    ...(reference.replyTo && { quotedId: reference.replyTo.id }),
  };
}

/**
 * Hand an addressed follow-up to its author's running turn in the same
 * channel. True ⇒ folded (reacted 👀; the caller must NOT queue it).
 * True as well when it was deleted meanwhile: nobody waits for an answer.
 * False ⇒ no such turn, it can't take input yet or any more, or Prism
 * refused — queue it as today.
 */
export async function tryFoldIntoRunningTurn(
  message: Message,
  replyMode: ReplyMode,
): Promise<boolean> {
  if (replyMode === "ambient") return false;
  // A right-click ask is answered under the message it was right-clicked
  // on; folded into a running turn, its answer would land under that
  // turn's trigger instead.
  if (isContextAsk(message)) return false;
  const turn = activeTurns.get(keyOf(message.channelId, message.author.id));
  if (!turn || turn.closed || !turn.conversationId) return false;
  if (message.id === turn.triggerMessageId) return false;

  // What it replies to: the cache answers at once; only a miss waits on a
  // fetch, after which the turn may have ended.
  let quoted = cachedQuoteOf(message);
  if (!quoted && message.reference?.messageId) {
    quoted = await quotedMessageOf(message);
  }
  if (DiscordState.isMessageCancelled(message.id)) return true;
  const { closed, conversationId } = turn;
  if (closed || !conversationId) return false;

  let text: string;
  let images: string[];
  let quotedId: string | undefined;
  let name: string;
  try {
    ({ text, images, quotedId } = buildFoldInput(message, quoted));
    name = DiscordUtilityService.getUsernameNoSpaces(message);
  } catch (error: unknown) {
    console.warn(
      `⚠️ [TurnSteering] Could not build follow-up ${message.id} for its turn — queueing it instead: ${(error as Error).message}`,
    );
    return false;
  }

  // Taken for a reply from here on: an edit while the post is in flight
  // must not queue a second one (same rule as acceptAndQueueReply).
  DiscordState.markAcceptedForReply(message.id);
  const fold: FoldedMessage = {
    message,
    replyMode,
    ...(quotedId && { quotedId }),
    turn: { role: "user", name, content: text },
    images,
    // postAgentInput never throws — null is "not taken".
    posted: PrismService.postAgentInput(
      conversationId,
      { text, images },
      turn.username,
    ),
  };
  // Registered before the post settles so settle() waits for it.
  turn.folds.push(fold);
  fold.inputId = await fold.posted;

  if (!fold.inputId) {
    DiscordState.forgetAcceptedForReply(message.id);
    return DiscordState.isMessageCancelled(message.id);
  }
  console.log(
    `🧵 [TurnSteering] Folded ${message.author.username}'s follow-up ${message.id} into running turn ${conversationId} (input ${fold.inputId}).`,
  );
  if (DiscordState.isMessageCancelled(message.id)) {
    turn.reconsider();
    return true;
  }
  try {
    await message.react(FOLDED_REACTION);
  } catch (error: unknown) {
    console.warn(
      `⚠️ [TurnSteering] Could not react ${FOLDED_REACTION} to ${message.id}: ${(error as Error).message}`,
    );
  }
  return true;
}

/**
 * Whether a message is a reply its author makes while their own turn is
 * running in that channel: it points that turn at the message it replies
 * to, so it joins the turn without naming him.
 */
export function pointsIntoRunningTurn(message: Message): boolean {
  if (message.type !== MessageType.Reply || !message.reference?.messageId) {
    return false;
  }
  // Only a picture is something to point at; a reply under plain chat
  // stays ordinary chat.
  const quoted = cachedQuoteOf(message);
  if (!quoted || !hasPicture(quoted)) return false;
  const turn = activeTurns.get(keyOf(message.channelId, message.author.id));
  return !!turn && !turn.closed && !!turn.conversationId;
}

/**
 * A message was edited or deleted: every turn in its channel whose folds
 * quote it holds a stale copy and must not freeze it into the session.
 */
export function noteMessageChanged(channelId: string, messageId: string): void {
  for (const turn of activeTurns.values()) {
    if (turn.channelId !== channelId) continue;
    if (
      turn.folds.some(
        (fold) => fold.quotedId === messageId || fold.message.id === messageId,
      )
    ) {
      turn.quoteChanged = true;
      turn.reconsider();
    }
  }
}

/** Whether a turn is still running in the channel. */
export function hasRunningTurnIn(channelId: string): boolean {
  for (const turn of activeTurns.values()) {
    if (turn.channelId === channelId && !turn.closed) return true;
  }
  return false;
}

/** Test hook. */
export function resetTurnSteering(): void {
  activeTurns.clear();
}
