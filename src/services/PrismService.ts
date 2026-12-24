import config from "#root/config.ts";
import { PrismApiClient } from "@rodrigo-barraza/utilities-library/service";
import type {
  GenerateTextParams,
  AgentResponseParams,
  PrismSseEvent,
  PromptCacheWindow,
  GenerateImageParams,
  CaptionImageParams,
  TranscribeAudioParams,
  MemoryExtractParams,
  MemorySearchParams,
  EmbeddingParams,
} from "#root/types/prism.ts";

/** Map lupos provider types to Prism provider names */
const PROVIDER_MAP = {
  OPENAI: "openai",
  ANTHROPIC: "anthropic",
  LOCAL: "lm-studio",
  GOOGLE: "google",
};

// Lazy so a missing PRISM_API_URL fails at call time (matching the old
// fetch-time failure), not at module load — the bot must still boot for
// Discord features that don't touch Prism.
let client: PrismApiClient | null = null;
function prism(): PrismApiClient {
  if (!client) {
    client = new PrismApiClient({
      baseUrl: config.PRISM_API_URL as string,
      project: "lupos",
      defaultUsername: "lupos",
      // Prism admits a server only with the service secret (x-api-secret);
      // the x-username sent beside it names the member Lupos speaks for.
      apiSecret: config.PRISM_SERVICE_API_SECRET,
      // A hung Prism call must never hang Lupos — replies drain through a
      // serial queue, so an unbounded request freezes every channel.
      defaultTimeoutMs: 120_000,
    });
  }
  return client;
}

function resolveProvider(type: string): string {
  const provider = PROVIDER_MAP[type as keyof typeof PROVIDER_MAP];
  if (!provider) {
    throw new Error(`Unknown provider type: ${type}`);
  }
  return provider;
}

// Streaming agent turns can run far past the 120s default while tools
// execute — the abort signal covers the whole SSE read, so give it the
// same ceiling prism-service allows an agentic loop.
export const AGENT_STREAM_TIMEOUT_MS = 600_000;

// POST /agent/stop is a registry lookup on Prism's side — a slow answer
// means Prism is struggling, and the stop is best effort anyway.
const AGENT_STOP_TIMEOUT_MS = 5_000;

// POST /agent/input is a mailbox post on Prism's side. A follow-up that
// can't be folded in this long is queued as its own turn instead.
const AGENT_INPUT_TIMEOUT_MS = 5_000;

// Every Discord agent turn carries a hard budget (contract §1): Prism
// ends the agentic loop at whichever ceiling it reaches first.
export const DEFAULT_AGENT_MAX_ITERATIONS = 10;
export const DEFAULT_AGENT_MAX_COST_DOLLARS = 0.5;

// Reasoning effort per turn (round-2 contract §3). Lupos's replies are a
// sentence or two; 85% of his output tokens were reasoning at the old
// fixed 10k-token budget. "low" is measured, not guessed: prism-service
// scripts/evals/lupos (10 cases × k=3, 2026-09-22) passed 10/10 pass^k at
// both low and the old budget, with low at 6.0 s mean vs 10.8 s and 27%
// cheaper; "medium" was barely faster than the budget (12.4 vs 13.0 s).
export const AGENT_THINKING_LEVELS = ["minimal", "low", "medium", "high"] as const;
export type AgentThinkingLevel = (typeof AGENT_THINKING_LEVELS)[number];
export const DEFAULT_AGENT_THINKING_LEVEL: AgentThinkingLevel = "low";

let warnedThinkingLevel: string | null = null;

/**
 * The thinkingLevel sent on every /agent call: AGENT_THINKING_LEVEL when
 * it names one of AGENT_THINKING_LEVELS (case-insensitive), else
 * DEFAULT_AGENT_THINKING_LEVEL — with one warning per distinct bad value.
 */
export function resolveAgentThinkingLevel(
  settings: { AGENT_THINKING_LEVEL?: string } = config,
): AgentThinkingLevel {
  const raw = settings.AGENT_THINKING_LEVEL?.trim().toLowerCase();
  if (!raw) return DEFAULT_AGENT_THINKING_LEVEL;
  if ((AGENT_THINKING_LEVELS as readonly string[]).includes(raw)) {
    return raw as AgentThinkingLevel;
  }
  if (warnedThinkingLevel !== raw) {
    warnedThinkingLevel = raw;
    console.warn(
      `⚠️ [PrismService] AGENT_THINKING_LEVEL "${settings.AGENT_THINKING_LEVEL}" is not one of ${AGENT_THINKING_LEVELS.join("/")} — using "${DEFAULT_AGENT_THINKING_LEVEL}".`,
    );
  }
  return DEFAULT_AGENT_THINKING_LEVEL;
}

/**
 * The per-turn budget sent on every /agent call: AGENT_MAX_ITERATIONS /
 * AGENT_MAX_COST_DOLLARS when they hold a positive number, else the
 * defaults above.
 */
export function resolveAgentTurnBudget(
  settings: {
    AGENT_MAX_ITERATIONS?: string;
    AGENT_MAX_COST_DOLLARS?: string;
  } = config,
): { maxIterations: number; maxCostDollars: number } {
  const maxIterations = Number(settings.AGENT_MAX_ITERATIONS);
  const maxCostDollars = Number(settings.AGENT_MAX_COST_DOLLARS);
  return {
    maxIterations:
      Number.isInteger(maxIterations) && maxIterations > 0
        ? maxIterations
        : DEFAULT_AGENT_MAX_ITERATIONS,
    maxCostDollars:
      Number.isFinite(maxCostDollars) && maxCostDollars > 0
        ? maxCostDollars
        : DEFAULT_AGENT_MAX_COST_DOLLARS,
  };
}

/** Lupos gave up on an agent turn (e.g. its trigger message was deleted). */
export class AgentTurnAbortedError extends Error {
  constructor(reason: string) {
    super(`Agent turn abandoned: ${reason}`);
    this.name = "AgentTurnAbortedError";
  }
}

function abortReasonText(signal: AbortSignal): string {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason.message;
  return typeof reason === "string" && reason ? reason : "aborted";
}

/**
 * The conversation id an /agent stream event carries. Prism mints one
 * for a new conversation and sends it on the stream's first events —
 * it is the handle POST /agent/stop and POST /agent/input take.
 */
export function conversationIdOf(event: PrismSseEvent): string | null {
  const conversationId = event.conversationId;
  return typeof conversationId === "string" && conversationId
    ? conversationId
    : null;
}

/**
 * Parse a Prism SSE stream (`data: {json}\n\n` frames), invoking
 * `onEvent` per event as it arrives and returning the full event list.
 * Malformed frames (keep-alives, partial writes) are skipped; a throwing
 * `onEvent` never breaks the read. Aborting `signal` cancels the read
 * and rejects with AgentTurnAbortedError.
 */
export async function readSseEvents(
  response: Response,
  onEvent?: (event: PrismSseEvent) => void,
  signal?: AbortSignal,
): Promise<PrismSseEvent[]> {
  if (!response.body) throw new Error("Prism SSE response has no body");
  if (signal?.aborted) {
    await response.body.cancel().catch(() => {});
    throw new AgentTurnAbortedError(abortReasonText(signal));
  }
  const events: PrismSseEvent[] = [];
  const reader = response.body.getReader();
  // Cancelling the reader settles the pending read() as done, which
  // ends the loop below; the abort check after it turns that into a
  // rejection instead of a normal (truncated) return.
  const cancelRead = () => {
    reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", cancelRead, { once: true });
  const decoder = new TextDecoder();
  let buffered = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffered += decoder.decode(value, { stream: true });
      let frameEnd = buffered.indexOf("\n\n");
      while (frameEnd !== -1) {
        const frame = buffered.slice(0, frameEnd);
        buffered = buffered.slice(frameEnd + 2);
        for (const line of frame.split("\n")) {
          if (!line.startsWith("data: ")) continue;
          try {
            const event = JSON.parse(line.slice(6)) as PrismSseEvent;
            events.push(event);
            try {
              onEvent?.(event);
            } catch {
              // Status updates are cosmetic — never let them kill the reply.
            }
          } catch {
            // Skip non-JSON frames.
          }
        }
        frameEnd = buffered.indexOf("\n\n");
      }
    }
  } finally {
    signal?.removeEventListener("abort", cancelRead);
  }
  if (signal?.aborted) {
    throw new AgentTurnAbortedError(abortReasonText(signal));
  }
  return events;
}

/**
 * Rebuild the /agent?stream=false JSON shape from streamed events.
 * Mirrors prism-service SseUtilities.buildJsonResponseFromEvents for the
 * fields Lupos consumes, so both call paths return identical data.
 * NOTE: streamed image events are lightweight — base64 `data` is stripped
 * when a minioRef exists (createSseEmitter), so images usually arrive as
 * minioRef-only here.
 */
export function aggregateAgentEvents(events: PrismSseEvent[]) {
  const errorEvent = events.find((event) => event.type === "error");
  if (errorEvent) {
    throw new Error(errorEvent.message || "Prism agent stream error");
  }
  const doneEvent =
    events.find((event) => event.type === "done") ?? ({} as PrismSseEvent);

  // Split streamed text at tool-call boundaries: each agentic pass's
  // chunks form one segment. Only the LAST non-empty segment is the
  // reply — models sometimes leak planning/reasoning as content on
  // mid-loop passes, and joining every pass would prepend that noise
  // to the real answer. Last NON-EMPTY (not merely last) so a reply
  // written just before a trailing tool call (e.g.
  // react_to_discord_message) still counts when the final pass is
  // silent.
  //
  // A follow-up folded in through POST /agent/input and applied at
  // `before_end` is the exception: the pass before it had already
  // written the finished reply to the trigger, and the turn only went
  // on to answer the follow-up — both answers are the reply. (At any
  // other boundary the fold needs no split: `iteration_start` and
  // `after_tools` follow a tool call, `turn_end` has no text after it,
  // and `native_steer` lands mid-stream inside one continuing pass.)
  const textSegments: { text: string; finished: boolean }[] = [
    { text: "", finished: false },
  ];
  for (const event of events) {
    const current = textSegments[textSegments.length - 1];
    if (event.type === "chunk") {
      current.text += event.content ?? "";
    } else if (
      event.type === "tool_execution" &&
      event.status === "calling"
    ) {
      textSegments.push({ text: "", finished: false });
    } else if (
      event.type === "turn_input" &&
      event.boundary === "before_end"
    ) {
      current.finished = true;
      textSegments.push({ text: "", finished: false });
    }
  }
  const lastIndex = textSegments.findLastIndex(
    (segment) => segment.text.trim().length > 0,
  );
  const replyText = textSegments
    .filter(
      (segment, index) =>
        segment.text.trim().length > 0 &&
        (index === lastIndex || (segment.finished && index < lastIndex)),
    )
    .map((segment) => segment.text)
    .join("\n\n");

  return {
    text: replyText || null,
    images: events
      .filter((event) => event.type === "image")
      .map((event) => ({
        data: event.data,
        mimeType: event.mimeType,
        minioRef: event.minioRef || null,
      })),
    toolCalls: events
      .filter(
        (event) =>
          event.type === "tool_execution" && event.status === "calling",
      )
      .map((event) => ({ name: event.tool?.name, args: event.tool?.args })),
    toolResults: events
      .filter(
        (event) =>
          event.type === "tool_execution" &&
          (event.status === "done" || event.status === "error"),
      )
      .map((event) => ({
        name: event.tool?.name,
        args: event.tool?.args,
        result: event.tool?.result,
        status: event.status,
      })),
    audioRef: doneEvent.audioRef || null,
    model: doneEvent.model,
    provider: doneEvent.provider,
    promptCache: doneEvent.promptCache ?? null,
  };
}

export default class PrismService {
  // ---------------------------------------------------------------------------
  // Chat
  // ---------------------------------------------------------------------------

  /**
   * Generate text via Prism's /chat endpoint.
   */
  static async generateText({
    messages,
    type,
    model,
    systemPrompt,
    maxTokens,
    temperature,
    thinkingEnabled,
    responseFormat,
    timeoutMs,
    username = "lupos",
    traceId,
  }: GenerateTextParams) {
    // Flat: /chat never read the nested `options` bag these used to ride
    // in, so every maxTokens/temperature sent that way was dropped.
    const data = await prism().chat({
      provider: resolveProvider(type),
      model,
      messages,
      ...(maxTokens && { maxTokens }),
      ...(temperature !== undefined && { temperature }),
      ...(thinkingEnabled !== undefined && { thinkingEnabled }),
      ...(responseFormat && { responseFormat }),
      systemPrompt,
      traceId,
      username,
      timeoutMs,
    });

    return {
      text: data.text,
      model: data.model,
      provider: data.provider,
    };
  }

  // ---------------------------------------------------------------------------
  // Agent — autonomous agentic loop with tool calling
  // ---------------------------------------------------------------------------

  /**
   * Generate a response via Prism's /agent endpoint.
   * The agent autonomously decides which tools to call (e.g. generate_image, search_web)
   * and returns the final response after executing the full agentic loop.
   *
   * Prism assembles the personality system prompt server-side via
   * AgentPersonaRegistry — Lupos only sends structured runtime context
   * (Discord info, participants, trending data, etc.) via agentContext.
   */
  static async generateAgentResponse({
    messages,
    type,
    model,
    agentContext,
    maxTokens,
    thinkingEnabled,
    thinkingLevel,
    maxIterations,
    maxCostDollars,
    username = "lupos",
    traceId,
    promptCacheKey,
    onEvent,
    signal,
  }: AgentResponseParams) {
    const budget = resolveAgentTurnBudget();
    const requestBody = {
      provider: resolveProvider(type),
      model,
      messages,
      agent: "LUPOS",
      // Nobody can answer an approval prompt from Discord: an unattended
      // turn refuses whatever would ask instead of waiting on it, and
      // the LUPOS persona's own allow-list decides what runs (round-2
      // contract §1). A Prism with that allow-list pins LUPOS to dontAsk
      // and IGNORES autoApprove for him; autoApprove stays only for a
      // Prism that predates it — without it, every write-tier tool he
      // uses (reactions, gold, generate_image) would be refused there.
      // Both flags let lupos-bot and Prism deploy in either order; drop
      // autoApprove once every Prism has the LUPOS allow-list.
      unattended: true,
      autoApprove: true,
      // enabledTools are defined by the LUPOS persona in AgentPersonaRegistry
      agentContext,
      maxTokens,
      thinkingEnabled,
      thinkingLevel: thinkingLevel ?? resolveAgentThinkingLevel(),
      maxIterations: maxIterations ?? budget.maxIterations,
      maxCostDollars: maxCostDollars ?? budget.maxCostDollars,
      traceId,
      ...(promptCacheKey && { promptCacheKey }),
    };

    let data;
    if (onEvent) {
      // Streaming path: consume /agent SSE so live events (thinking, tool
      // calls) can drive presence statuses, then rebuild the same JSON
      // shape the non-streaming path returns.
      if (signal?.aborted) {
        throw new AgentTurnAbortedError(abortReasonText(signal));
      }
      const response = await prism().requestRaw("/agent", {
        body: { ...requestBody, skipConversation: true },
        username,
        timeoutMs: AGENT_STREAM_TIMEOUT_MS,
      });
      // Prism runs /agent with persistOnDisconnect: a turn Lupos walks
      // away from keeps running (and spending) until it finishes. The
      // conversation id from the stream's first events is the handle to
      // stop it whenever Lupos gives up — timeout, trigger deleted, a
      // broken stream or an error after the turn started.
      let conversationId: string | null = null;
      let stopRequested = false;
      const stopTurn = () => {
        if (!conversationId || stopRequested) return;
        stopRequested = true;
        void PrismService.stopAgentTurn(conversationId, username);
      };
      try {
        const events = await readSseEvents(
          response,
          (event) => {
            conversationId ??= conversationIdOf(event);
            onEvent(event);
          },
          signal,
        );
        // A stream that closes without `done` lost its connection
        // mid-turn — nobody is reading that turn any more.
        if (!events.some((event) => event.type === "done")) stopTurn();
        // Throws on an `error` event.
        data = aggregateAgentEvents(events);
      } catch (error: unknown) {
        stopTurn();
        throw error;
      }
    } else {
      data = await prism().agent({ ...requestBody, username });
    }

    // finalText (non-streaming path) carries only the last agentic
    // pass's text — prefer it over the legacy all-passes join so
    // mid-loop reasoning leaks never reach Discord.
    const finalText = (data as { finalText?: string | null }).finalText;
    return {
      text: finalText || data.text || null,
      images: data.images || [],
      toolCalls: data.toolCalls || [],
      toolResults: data.toolResults || [],
      audioRef: data.audioRef || null,
      model: data.model,
      provider: data.provider,
      promptCache:
        (data as { promptCache?: PromptCacheWindow | null }).promptCache ?? null,
    };
  }

  /**
   * Hand a message to the RUNNING /agent turn on this conversation
   * (POST /agent/input — Prism's steering mailbox). Resolves the input id
   * Prism acknowledges it by on the turn's stream (`turn_input` events),
   * or null when it was not taken: 409 (no turn open any more — the turn
   * ended or sealed its mailbox), any other error, or a timeout. Never
   * throws; null means "queue it as its own turn".
   */
  static async postAgentInput(
    conversationId: string,
    { text, images }: { text: string; images?: string[] },
    username = "lupos",
  ): Promise<string | null> {
    try {
      const posted = (await prism().request("/agent/input", {
        body: {
          conversationId,
          text,
          ...(images?.length ? { images } : {}),
        },
        username,
        timeoutMs: AGENT_INPUT_TIMEOUT_MS,
      })) as { ok?: boolean; inputId?: unknown };
      return posted?.ok && typeof posted.inputId === "string"
        ? posted.inputId
        : null;
    } catch (error: unknown) {
      console.log(
        `🧵 [PrismService] Turn ${conversationId} did not take the follow-up: ${(error as Error)?.message ?? error}`,
      );
      return null;
    }
  }

  /**
   * Stop a running /agent turn (POST /agent/stop). Best effort — never
   * throws: a 404 only means the turn had already finished.
   */
  static async stopAgentTurn(
    conversationId: string,
    username = "lupos",
  ): Promise<boolean> {
    try {
      await prism().request("/agent/stop", {
        body: { conversationId },
        username,
        timeoutMs: AGENT_STOP_TIMEOUT_MS,
      });
      console.log(
        `🛑 [PrismService] Stopped abandoned agent turn ${conversationId}`,
      );
      return true;
    } catch (error: unknown) {
      console.warn(
        `🛑 [PrismService] Could not stop agent turn ${conversationId} (it may have finished): ${(error as Error)?.message ?? error}`,
      );
      return false;
    }
  }

  /**
   * Generate an image via Prism's /chat endpoint.
   */
  static async generateImage({
    prompt,
    provider = "google",
    model,
    images = [],
    username = "lupos",
    systemPrompt,
    traceId,
  }: GenerateImageParams) {
    const imageDataUrls = images.map((image) => {
      if (typeof image === "string") return image;
      return `data:${image.mimeType || "image/png"};base64,${image.imageData}`;
    });

    const result = await prism().chat({
      provider,
      model,
      messages: [
        {
          role: "user",
          content: prompt,
          ...(imageDataUrls.length > 0 && { images: imageDataUrls }),
        },
      ],
      systemPrompt,
      traceId,
      forceImageGeneration: true,
      username,
    });

    const firstImage = result.images?.[0];
    return {
      imageData: firstImage?.data || null,
      mimeType: firstImage?.mimeType || "image/png",
      minioRef: firstImage?.minioRef || null,
      text: result.text || null,
      model: result.model,
      provider: result.provider,
    };
  }

  /**
   * Fetch an agent's live somatic snapshot (Plutchik emotion + physical
   * stats) from prism-service's GET /somatic/:agentId — the mood/body
   * state the agent reasons with.
   */
  static async getSomaticSnapshot(agentId = "LUPOS") {
    return prism().request(`/somatic/${encodeURIComponent(agentId)}`, {
      method: "GET",
      username: "lupos",
    });
  }

  /**
   * Fetch an agent's emotion/physical time series from prism-service's
   * GET /somatic/:agentId/history — one point per somatic persist tick
   * ({at, dominant, intensity, wheel, physical}), ascending, 30-day TTL.
   */
  static async getSomaticHistory(hours = 24, agentId = "LUPOS") {
    return prism().request(
      `/somatic/${encodeURIComponent(agentId)}/history?hours=${encodeURIComponent(hours)}`,
      {
        method: "GET",
        username: "lupos",
      },
    );
  }

  /**
   * Caption / describe an image via Prism's /chat endpoint.
   */
  static async captionImage({
    images,
    prompt,
    provider = "openai",
    model,
    username = "lupos",
    systemPrompt,
    traceId,
  }: CaptionImageParams) {
    const normalizedImages = Array.isArray(images) ? images : [images];

    return prism().chat({
      provider,
      model,
      messages: [{ role: "user", content: prompt, images: normalizedImages }],
      systemPrompt,
      traceId,
      username,
    });
  }

  /**
   * Transcribe audio via Prism's /audio-to-text endpoint.
   */
  static async transcribeAudio({
    audio,
    mimeType = "audio/mpeg",
    provider = "openai",
    model,
    language,
    username = "lupos",
    traceId,
  }: TranscribeAudioParams) {
    const result = await prism().transcribeAudio({
      audio,
      mimeType,
      provider,
      model,
      language,
      traceId,
      username,
    });

    return {
      text: result.text,
    };
  }

  // ---------------------------------------------------------------------------
  // Memory
  // ---------------------------------------------------------------------------

  /**
   * Extract and store memories from a conversation chunk. Participants
   * travel as `{ id, username, displayName }` objects so Prism can
   * attribute each fact to a person — posted directly because the shared
   * client's extractMemories still types them as strings.
   */
  static async extractMemories({
    guildId,
    channelId,
    messages,
    participants,
    sourceMessageId,
    traceId,
  }: MemoryExtractParams) {
    const body: Record<string, unknown> = { guildId, channelId, messages };
    if (participants) body.participants = participants;
    if (sourceMessageId) body.sourceMessageId = sourceMessageId;
    if (traceId) body.traceId = traceId;
    return prism().request("/memory/extract", { body });
  }

  /**
   * Search for relevant memories using vector similarity.
   */
  static async searchMemories({
    guildId,
    userIds,
    queryText,
    limit = 10,
    traceId,
  }: MemorySearchParams) {
    return prism().searchMemories({
      guildId,
      userIds,
      queryText,
      limit,
      traceId,
    });
  }

  // ---------------------------------------------------------------------------
  // Embeddings
  // ---------------------------------------------------------------------------

  /**
   * Generate an embedding vector for text via Prism's /embed endpoint.
   */
  static async generateEmbedding({
    text,
    provider = "openai",
    model,
    traceId,
  }: EmbeddingParams) {
    return prism().embed({ text, provider, model, traceId });
  }
}
