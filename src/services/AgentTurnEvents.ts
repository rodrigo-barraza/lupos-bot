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
  /** The follow-ups (input ids) the replies it had finished are to. */
  answeredInputs?: string[];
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
 * A turn that broke off has no last pass, only those finished replies: they
 * answer the follow-ups that had joined by then, and no later one.
 */
function replyOf(
  events: PrismSseEvent[],
  interrupted: boolean,
): { text: string | null; answeredInputs: string[] } {
  const segments: Segment[] = [{ text: "", finished: false }];
  const joined: string[] = [];
  let answeredInputs: string[] = [];
  for (const event of events) {
    const current = segments[segments.length - 1];
    if (event.type === "chunk") {
      current.text += event.content ?? "";
    } else if (event.type === "tool_execution" && event.status === "calling") {
      segments.push({ text: "", finished: false });
    } else if (event.type === "turn_input") {
      if (event.boundary === "before_end") {
        const lastSpoken = segments.findLast(({ text }) => text.trim());
        if (lastSpoken && !lastSpoken.finished) {
          lastSpoken.finished = true;
          answeredInputs = [...joined];
        }
        segments.push({ text: "", finished: false });
      }
      joined.push(String(event.id));
    }
  }
  const spoken = segments.filter((segment) => segment.text.trim());
  const reply = spoken.filter(
    (segment, index) =>
      segment.finished || (!interrupted && index === spoken.length - 1),
  );
  return {
    text: reply.map((segment) => segment.text).join("\n\n") || null,
    answeredInputs,
  };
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
  const { text, answeredInputs } = replyOf(events, interrupted);

  const turn: AgentTurnResult = {
    text,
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
  if (turn.text || carriesMedia(turn)) {
    return { ...turn, interrupted: true, answeredInputs };
  }
  if (ended) throw new Error(ended.message || "Prism agent stream error");
  throw (
    readFailure ?? new Error("Prism agent stream ended before the turn did")
  );
}
