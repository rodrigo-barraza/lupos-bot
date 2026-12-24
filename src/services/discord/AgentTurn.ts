// ============================================================
// AgentTurn — running one agent request to its end
// ============================================================
// A request ends early when the message it answers is deleted. When it is
// a follow-up that joined it (TurnSteering) that gets deleted, the asker
// has taken that part back, so the answer must not follow it:
//   - the request is dropped and made again without the deleted message,
//     once, with the follow-ups that still stand in it from the start;
//   - unless it has already acted: a picture drawn or a reminder set is
//     not made twice. It then runs to its end, and what he wrote or made
//     only for the deleted message is left out where it stands apart,
//     which it does when that message joined after he had finished what
//     came before. An answer that mixes the two is posted as it is.
// ============================================================

import { aggregateAgentEvents } from "#root/services/AgentTurnEvents.ts";
import type { ChatMessage } from "#root/services/AIService.ts";
import type PrismService from "#root/services/PrismService.ts";
import DiscordState from "#root/services/discord/DiscordState.ts";
import { carriesMedia } from "#root/services/discord/TurnMedia.ts";
import type { SteerableTurn } from "#root/services/discord/TurnSteering.ts";
import type { PrismSseEvent } from "#root/types/prism.ts";

export type AgentResponse = Awaited<
  ReturnType<typeof PrismService.generateAgentResponse>
>;

/** What each run of the request has of its own. */
interface AgentRun {
  messages: ChatMessage[];
  onEvent?: (event: PrismSseEvent) => void;
  signal?: AbortSignal;
}

/**
 * The events without the answers that were only to `deleted` follow-ups. A
 * new answer begins at each `before_end` a follow-up joined at; it stays
 * when any other follow-up joined it before its end. The inputs stay too,
 * since they mark where the answer before them was finished.
 */
export function withoutAnswersTo(
  events: PrismSseEvent[],
  deleted: ReadonlySet<string>,
): PrismSseEvent[] {
  const answers: PrismSseEvent[][] = [[]];
  let joining = false;
  for (const event of events) {
    const joins = event.type === "turn_input";
    if (joins && !joining && event.boundary === "before_end") answers.push([]);
    answers[answers.length - 1].push(event);
    joining = joins;
  }
  const isUnwanted = (answer: PrismSseEvent[], index: number) =>
    index > 0 &&
    answer.every(
      ({ type, boundary, id }) =>
        type !== "turn_input" ||
        boundary === "turn_end" ||
        deleted.has(String(id)),
    );
  return answers.flatMap((answer, index) =>
    isUnwanted(answer, index)
      ? answer.filter(({ type }) =>
          ["turn_input", "done", "error"].includes(type),
        )
      : answer,
  );
}

type Outcome = Pick<
  AgentResponse,
  "text" | "images" | "toolCalls" | "toolResults" | "audioRef"
>;

/** What the events come to, or null when they hold nothing to post. */
function outcomeOf(events: PrismSseEvent[]): Outcome | null {
  try {
    const turn = aggregateAgentEvents(events);
    const { text, images, toolCalls, toolResults, audioRef } = turn;
    const outcome = { text, images, toolCalls, toolResults, audioRef };
    return text || carriesMedia(turn) ? outcome : null;
  } catch {
    // It broke off with nothing finished.
    return null;
  }
}

function hasRecording({ toolResults }: Outcome, audioRef: string): boolean {
  return toolResults.some(
    ({ result }) =>
      (result as { audioRef?: unknown } | null)?.audioRef === audioRef,
  );
}

/**
 * The response as it would be had the deleted follow-ups got no answer, or
 * as it is when that would leave nothing to post.
 */
function leaveOut(
  response: AgentResponse,
  events: PrismSseEvent[],
  deleted: ReadonlySet<string>,
): AgentResponse {
  const rest = outcomeOf(withoutAnswersTo(events, deleted));
  if (!rest) return response;
  // The turn names its last recording as its own, whoever it was for.
  const { audioRef } = rest;
  if (audioRef && hasRecording(response, audioRef)) {
    if (!hasRecording(rest, audioRef)) rest.audioRef = null;
  }
  return { ...response, ...rest };
}

/**
 * Run the request `ask` makes until it has an answer. `directive` names the
 * message to answer, and the follow-ups that go with it from the start.
 */
export async function runAgentTurn({
  triggerId,
  conversation,
  directive,
  steering,
  onEvent,
  ask,
}: {
  triggerId: string;
  conversation: ChatMessage[];
  directive: (followUpIds: string[]) => ChatMessage;
  steering?: SteerableTurn | null;
  onEvent?: (event: PrismSseEvent) => void;
  ask: (run: AgentRun) => Promise<AgentResponse>;
}): Promise<AgentResponse> {
  // A trigger deleted mid-turn abandons the turn: the stream read stops
  // and Prism is told to stop the (otherwise still running) turn.
  const trigger = DiscordState.watchCancellation(triggerId);
  let events: PrismSseEvent[] = [];
  const run = (followUps: SteerableTurn["folds"], signals: AbortSignal[]) => {
    events = [];
    return ask({
      messages: [
        ...conversation,
        ...followUps.map(({ turn, images }) =>
          images?.length ? { ...turn, images } : turn,
        ),
        directive(followUps.map(({ message }) => message.id)),
      ],
      // Stream the agent SSE when a status tracker or a steerable turn is
      // watching — presence shows live thinking/tool progress, and a
      // follow-up can join once the stream names the conversation. The
      // return shape is identical either way.
      ...((onEvent || steering) && {
        onEvent: (event: PrismSseEvent) => {
          events.push(event);
          steering?.observe(event);
          onEvent?.(event);
        },
        signal: AbortSignal.any(signals),
      }),
    });
  };
  try {
    if (!steering) return await run([], [trigger.signal]);
    let response = await run([], [trigger.signal, steering.dropped]).catch(
      (error: unknown) => {
        if (trigger.signal.aborted || !steering.dropped.aborted) throw error;
        return null;
      },
    );
    if (!response || steering.mustStartOver()) {
      console.log(
        `🧵 [AgentTurn] A follow-up to ${triggerId} was deleted: answering again without it.`,
      );
      response = await run(steering.startOver(), [trigger.signal]);
    }
    const deleted = steering.conclude(response);
    return deleted.size ? leaveOut(response, events, deleted) : response;
  } finally {
    trigger.dispose();
    // The stream is over — a follow-up from now on is its own turn.
    steering?.close();
  }
}
