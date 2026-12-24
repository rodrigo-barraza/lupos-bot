// ============================================================
// AgentTurnEvents — what a streamed /agent turn brought back
// ============================================================
// Rebuilds the /agent?stream=false JSON shape from the events of a turn's
// stream (prism-service SseUtilities.buildJsonResponseFromEvents), so both
// call paths return the same data.
//
// A turn that broke off (an `error` event, a lost connection, a stream
// that closed without `done`) still hands back what it had FINISHED: a
// picture, track or code whose tool completed, and a reply completed before
// a follow-up joined. The text it was writing is dropped: a sentence cut in
// the middle, or planning between two tools, is not an answer.
//
// Which of the follow-ups that joined it (TurnSteering) a turn read, and
// which it answered, is read off the same events.
// ============================================================

import { carriesMedia } from "#root/services/discord/TurnMedia.ts";
import type {
  AgentImage,
  AgentUsage,
  PrismSseEvent,
  PromptCacheWindow,
} from "#root/types/prism.ts";

/** A turn's outcome, streamed or not. */
export interface AgentTurnResult {
  text: string | null;
  images: AgentImage[];
  toolCalls: { name?: string; args?: Record<string, unknown> }[];
  toolResults: {
    name?: string;
    args?: Record<string, unknown>;
    result?: unknown;
    status?: string;
  }[];
  audioRef: string | null;
  model?: string;
  provider?: string;
  promptCache: PromptCacheWindow | null;
  /** The turn's token counts, when Prism's reply carries them. */
  usage: AgentUsage | null;
  /** What the turn cost in dollars, by Prism's price list. */
  estimatedCost: number | null;
  /** The turn broke off; only what it had finished is here. */
  interrupted?: boolean;
}

// Boundaries at which Prism hands a follow-up over BEFORE the model's next
// pass: what follows has seen it. `turn_end` only files it into the
// transcript of a turn that is ending anyway.
const READ_BOUNDARIES = new Set<unknown>([
  "iteration_start",
  "after_tools",
  "before_end",
  "native_steer",
]);

function isRead(event: PrismSseEvent): boolean {
  return event.type === "turn_input" && READ_BOUNDARIES.has(event.boundary);
}

/** He had finished what he was saying when this follow-up joined. */
function endsAnAnswer(event: PrismSseEvent): boolean {
  return event.type === "turn_input" && event.boundary === "before_end";
}

/** The follow-ups (input ids) the turn read, `carried` from its start. */
export function readInputs(
  events: PrismSseEvent[],
  carried: Iterable<string>,
): Set<string> {
  return new Set([
    ...carried,
    ...events.filter(isRead).map(({ id }) => String(id)),
  ]);
}

/**
 * The follow-ups (input ids) the turn answered: every one it read, or, when
 * it broke off, those it had read by the time it last finished something, be
 * that a reply or a thing it made.
 */
export function answeredInputs(
  events: PrismSseEvent[],
  carried: Iterable<string>,
  interrupted: boolean,
): Set<string> {
  if (!interrupted) return readInputs(events, carried);
  let finishedAt = -1;
  let spoke = false;
  let drew = false;
  for (const [index, event] of events.entries()) {
    if (event.type === "chunk") {
      spoke ||= !!event.content?.trim();
    } else if (event.type === "image") {
      drew = true;
    } else if (isToolOutcome(event)) {
      const result = toolResultOf(event);
      if (
        (drew && result.status === "done") ||
        carriesMedia({ toolResults: [result] })
      ) {
        finishedAt = index;
      }
      drew = false;
    } else if (endsAnAnswer(event) && spoke) {
      finishedAt = index;
      spoke = false;
    }
  }
  return finishedAt < 0
    ? new Set()
    : readInputs(events.slice(0, finishedAt), carried);
}

/**
 * The events without the answers that were only to `deleted` follow-ups. A
 * new answer begins where he had finished the one before and a follow-up
 * joined; it stays when any other follow-up joined it before its end. The
 * inputs stay too, since they mark where the answer before them ended.
 */
export function withoutAnswersTo(
  events: PrismSseEvent[],
  deleted: ReadonlySet<string>,
): PrismSseEvent[] {
  const answers: PrismSseEvent[][] = [[]];
  let joining = false;
  for (const event of events) {
    if (endsAnAnswer(event) && !joining) answers.push([]);
    answers[answers.length - 1].push(event);
    // Prism follows each input with a status: those that join together
    // are still one group.
    if (event.type !== "status") joining = event.type === "turn_input";
  }
  return answers.flatMap((answer, index) => {
    const isUnwanted =
      index > 0 &&
      answer.filter(isRead).every(({ id }) => deleted.has(String(id)));
    return isUnwanted
      ? answer.filter(({ type }) =>
          ["turn_input", "done", "error"].includes(type),
        )
      : answer;
  });
}

/** A stretch of the reply between two tool calls or follow-ups. */
interface Segment {
  text: string;
  /** It was complete before the turn went on. */
  finished: boolean;
}

/**
 * The reply is the last pass that wrote anything: models leak planning as
 * content on earlier passes, and a pass after a trailing tool call (a
 * reaction) may be silent.
 *
 * A follow-up applied at `before_end` is the exception: the last thing
 * written before it was already the finished reply to what came earlier, so
 * both answers are the reply. The other boundaries follow a tool call or
 * land inside one pass.
 *
 * A turn that broke off has no last pass, only those finished replies.
 */
function replyOf(events: PrismSseEvent[], interrupted: boolean): string | null {
  const segments: Segment[] = [{ text: "", finished: false }];
  for (const event of events) {
    const current = segments[segments.length - 1];
    if (event.type === "chunk") {
      current.text += event.content ?? "";
    } else if (event.type === "tool_execution" && event.status === "calling") {
      segments.push({ text: "", finished: false });
    } else if (endsAnAnswer(event)) {
      const lastSpoken = segments.findLast(({ text }) => text.trim());
      if (lastSpoken) lastSpoken.finished = true;
      segments.push({ text: "", finished: false });
    }
  }
  const spoken = segments.filter((segment) => segment.text.trim());
  const reply = spoken.filter(
    (segment, index) =>
      segment.finished || (!interrupted && index === spoken.length - 1),
  );
  return reply.map((segment) => segment.text).join("\n\n") || null;
}

/**
 * The turn's pictures, oldest first, each with the tool result it came
 * from: Prism sends a picture right before that tool's own completion
 * event. Streamed image events are lightweight — base64 `data` is stripped
 * when a minioRef exists — so images usually arrive as minioRef-only.
 */
function imagesOf(events: PrismSseEvent[]): AgentImage[] {
  const images: AgentImage[] = [];
  let unclaimed: AgentImage[] = [];
  for (const event of events) {
    if (event.type === "image") {
      const image: AgentImage = {
        data: event.data,
        mimeType: event.mimeType,
        minioRef: event.minioRef || null,
      };
      images.push(image);
      unclaimed.push(image);
    } else if (isToolOutcome(event)) {
      for (const image of unclaimed) image.madeBy = toolResultOf(event);
      unclaimed = [];
    }
  }
  return images;
}

function isToolOutcome(event: PrismSseEvent): boolean {
  return (
    event.type === "tool_execution" &&
    (event.status === "done" || event.status === "error")
  );
}

function toolResultOf(event: PrismSseEvent) {
  return {
    name: event.tool?.name,
    args: event.tool?.args,
    result: event.tool?.result,
    status: event.status,
  };
}

/**
 * The turn's outcome from its events. `readFailure` is what ended the
 * read of the stream, if anything did. Throws when the turn broke off
 * with nothing finished; a failure after `done` takes nothing away.
 */
export function aggregateAgentEvents(
  events: PrismSseEvent[],
  readFailure?: unknown,
): AgentTurnResult {
  const ended = events.find(
    (event) => event.type === "done" || event.type === "error",
  );
  const done = ended?.type === "done" ? ended : null;
  const interrupted = !done;
  const images = imagesOf(events);

  const turn: AgentTurnResult = {
    text: replyOf(events, interrupted),
    images: interrupted
      ? images.filter((image) => image.madeBy?.status === "done")
      : images,
    toolCalls: events
      .filter(
        (event) =>
          event.type === "tool_execution" && event.status === "calling",
      )
      .map((event) => ({ name: event.tool?.name, args: event.tool?.args })),
    toolResults: events.filter(isToolOutcome).map(toolResultOf),
    audioRef: done?.audioRef || null,
    model: done?.model,
    provider: done?.provider,
    promptCache: done?.promptCache ?? null,
    usage: done?.usage ?? null,
    estimatedCost: done?.estimatedCost ?? null,
  };
  if (!interrupted) return turn;
  if (turn.text || carriesMedia(turn)) return { ...turn, interrupted: true };
  if (ended) throw new Error(ended.message || "Prism agent stream error");
  throw (
    readFailure ?? new Error("Prism agent stream ended before the turn did")
  );
}
