// ============================================================
// AgentTurn — running one agent request to its end
// ============================================================
// A request ends early when the message it answers is deleted. When it is
// a follow-up that joined it (TurnSteering) that gets deleted, the asker
// has taken that part back, so no answer to it may be posted. One rule
// holds for every run of the request, the first or a later one:
//   - while the run has done nothing people can see, it is dropped and the
//     request is made again from the messages that still stand, up to
//     three times;
//   - once it has, or when the three are used up, it runs to its end: a
//     picture drawn or a reminder set is not made twice. What he wrote or
//     made after finishing the answer before is then posted only when a
//     message that still stands had asked for it. An answer that mixes the
//     two is posted as it is, and when nothing is left, nothing is posted.
// ============================================================

import { aggregateAgentEvents } from "#root/services/AgentTurnEvents.ts";
import type { ChatMessage } from "#root/services/AIService.ts";
import type PrismService from "#root/services/PrismService.ts";
import DiscordState from "#root/services/discord/DiscordState.ts";
import { carriesMedia } from "#root/services/discord/TurnMedia.ts";
import type {
  FoldedMessage,
  SteerableTurn,
} from "#root/services/discord/TurnSteering.ts";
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

type Outcome = Pick<
  AgentResponse,
  "text" | "images" | "toolCalls" | "toolResults" | "audioRef"
>;

const holdsSomething = (outcome: Outcome): boolean =>
  !!outcome.text || carriesMedia(outcome);

/** What the events come to, or null when nothing was finished. */
function outcomeOf(events: PrismSseEvent[]): Outcome | null {
  try {
    const { text, images, toolCalls, toolResults, audioRef } =
      aggregateAgentEvents(events);
    return { text, images, toolCalls, toolResults, audioRef };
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

/** The response as if `events` were all there was, or null for nothing. */
function responseFrom(
  events: PrismSseEvent[],
  response: AgentResponse,
): AgentResponse | null {
  const outcome = outcomeOf(events);
  if (!outcome) return null;
  // The turn names its last recording as its own, whoever it was for.
  const { audioRef } = outcome;
  if (audioRef && hasRecording(response, audioRef)) {
    if (!hasRecording(outcome, audioRef)) outcome.audioRef = null;
  }
  return holdsSomething(outcome) ? { ...response, ...outcome } : null;
}

/**
 * Run the request `ask` makes until it has an answer, or null when all it
 * came to was for follow-ups that are deleted. `directive` names the message
 * to answer, and the follow-ups that go with it from the start.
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
}): Promise<AgentResponse | null> {
  // A trigger deleted mid-turn abandons the turn: the stream read stops
  // and Prism is told to stop the (otherwise still running) turn.
  const trigger = DiscordState.watchCancellation(triggerId);
  const run = (followUps: FoldedMessage[], signals: AbortSignal[]) =>
    ask({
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
          steering?.observe(event);
          onEvent?.(event);
        },
        signal: AbortSignal.any(signals),
      }),
    });
  try {
    if (!steering) return await run([], [trigger.signal]);
    let followUps: FoldedMessage[] = [];
    for (;;) {
      const { dropped } = steering;
      const response = await run(followUps, [trigger.signal, dropped]).catch(
        (error: unknown) => {
          if (trigger.signal.aborted || !dropped.aborted) throw error;
          return null;
        },
      );
      await steering.seal();
      if (response && !steering.mustStartOver()) {
        const kept = steering.conclude(!!response.interrupted);
        return kept ? responseFrom(kept, response) : response;
      }
      console.log(
        `🧵 [AgentTurn] A follow-up to ${triggerId} was deleted: answering again without it.`,
      );
      followUps = steering.startOver();
    }
  } finally {
    trigger.dispose();
    // The stream is over — a follow-up from now on is its own turn.
    steering?.close();
  }
}
