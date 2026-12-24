// ============================================================
// AgentTurnEvents — what a streamed /agent turn brought back
// ============================================================
// Rebuilds the /agent?stream=false JSON shape from the events of a turn's
// stream (prism-service SseUtilities.buildJsonResponseFromEvents), so both
// call paths return the same data.
//
// A turn that broke off (an `error` event, a lost connection, a stream
// that closed without `done`) still hands back what it had FINISHED: a
// picture or track whose tool completed, and a reply completed before a
// follow-up joined. The text it was writing is dropped: a sentence cut in
// the middle, or planning between two tools, is not an answer.
// ============================================================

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

/**
 * The reply is the last pass that wrote anything: models leak planning as
 * content on earlier passes, and a pass after a trailing tool call (a
 * reaction) may be silent.
 *
 * A follow-up applied at `before_end` is the exception: the pass before it
 * had already finished the reply to the trigger, so both answers are the
 * reply. The other boundaries follow a tool call or land inside one pass.
 *
 * A turn that broke off has no last pass, only those finished replies.
 */
function replyTextOf(
  events: PrismSseEvent[],
  interrupted: boolean,
): string | null {
  const segments = [{ text: "", finished: false }];
  for (const event of events) {
    const current = segments[segments.length - 1];
    if (event.type === "chunk") {
      current.text += event.content ?? "";
    } else if (event.type === "tool_execution" && event.status === "calling") {
      segments.push({ text: "", finished: false });
    } else if (event.type === "turn_input" && event.boundary === "before_end") {
      current.finished = true;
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

/** Whether a broken-off turn finished anything a member can be given. */
function hasSomethingToGive(turn: AgentTurnResult): boolean {
  return (
    !!turn.text ||
    turn.images.length > 0 ||
    turn.toolResults.some(({ result }) => {
      const { audioRef, display } = (result ?? {}) as {
        audioRef?: unknown;
        display?: { kind?: unknown; url?: unknown };
      };
      return (
        !!audioRef ||
        ((display?.kind === "video" || display?.kind === "image") &&
          typeof display.url === "string")
      );
    })
  );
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
    text: replyTextOf(events, interrupted),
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
  if (hasSomethingToGive(turn)) return { ...turn, interrupted: true };
  if (ended) throw new Error(ended.message || "Prism agent stream error");
  throw (
    readFailure ?? new Error("Prism agent stream ended before the turn did")
  );
}
