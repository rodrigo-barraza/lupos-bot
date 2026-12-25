// ============================================================
// AgentTurnReply — asking the agent, and what becomes of its answer
// ============================================================
// Runs the turn on a prepared prompt, decides whether anything is posted,
// cleans the words, and freezes the turn for the channel's next one.
// ============================================================

import type { Message, User } from "discord.js";

import config from "#root/config.ts";
import AIService from "#root/services/AIService.ts";
import type { ChatMessage } from "#root/services/AIService.ts";
import CensorService from "#root/services/CensorService.ts";
import PrismService from "#root/services/PrismService.ts";
import {
  type AgentResponse,
  runAgentTurn,
} from "#root/services/discord/AgentTurn.ts";
import ChannelSessionCache from "#root/services/discord/ChannelSessionCache.ts";
import { withoutEmDashes } from "#root/services/discord/ChatVoice.ts";
import { displayNameOf } from "#root/services/discord/ConversationExtractor.ts";
import {
  type GeneratedReply,
  NO_REPLY,
  pictureOf,
  type TurnUsage,
} from "#root/services/discord/GeneratedReply.ts";
import type { ImageRulesRecord } from "#root/services/discord/ImageRules.ts";
import {
  buildRespondToDirective,
  conversationHasWithheldContent,
  isPassReply,
  isReactionOnlyReply,
  stripScaffoldingTags,
  withoutPassToken,
} from "#root/services/discord/MessageEnvelope.ts";
import type PrepTimings from "#root/services/discord/PrepTimings.ts";
import type { TurnHandles } from "#root/services/discord/ReplyTurnInput.ts";
import {
  appendVerbatimCodeResults,
  audioOf,
  carriesMedia,
  extractDisplayMediaUrl,
} from "#root/services/discord/TurnMedia.ts";
import utilities from "#root/utilities.ts";
import { isMessageContentWithheld } from "#root/wrappers/DiscordWrapper.ts";

/** A turn whose prompt is built. */
export interface PreparedTurn extends TurnHandles {
  message: Message;
  bot: User;
  /** The message it replies to. */
  repliedTo: Message | null;
  /** The conversation as sent, but for the respond-to tail. */
  conversation: ChatMessage[];
  agentContext: Record<string, unknown>;
  participantUserIds: string[];
  /** The rules of the pictures this turn draws on. */
  imageRuleRecords: ImageRulesRecord[];
  timings: PrepTimings;
  /** When the prompt was begun (performance.now()). */
  promptStartedAt: number;
}

const isAmbient = ({ replyMode }: PreparedTurn) => replyMode === "ambient";

/** The fast model of the configured provider. */
function agentModel(): string | undefined {
  return config.LANGUAGE_MODEL_TYPE === "GOOGLE"
    ? config.GOOGLE_LANGUAGE_MODEL_FAST
    : config.LANGUAGE_MODEL_TYPE === "OPENAI"
      ? config.FAST_LANGUAGE_MODEL_OPENAI
      : config.LANGUAGE_MODEL_TYPE === "LOCAL"
        ? config.FAST_LANGUAGE_MODEL_LOCAL
        : config.ANTHROPIC_LANGUAGE_MODEL_FAST;
}

/**
 * The respond-to directive is the ONLY per-request marker of which
 * message to answer. It rides as an ephemeral tail turn — never
 * committed to the session — so frozen envelopes stay byte-stable
 * and the provider prompt cache survives across triggers.
 * Without the MessageContent intent most envelopes are blank: the
 * directive says what a content-withheld envelope is, and — when the
 * message he answers replies to one — that he can't see it and how
 * they can show it to him.
 */
function respondToDirective(
  turn: PreparedTurn,
): (followUpIds: string[]) => ChatMessage {
  const { message, repliedTo, conversation } = turn;
  const isAmbientTurn = isAmbient(turn);
  const repliedToWithheld =
    !isAmbientTurn && repliedTo && isMessageContentWithheld(repliedTo)
      ? { author: displayNameOf(repliedTo) }
      : undefined;
  return (followUpIds: string[]): ChatMessage => ({
    role: "system",
    content: buildRespondToDirective({
      id: message.id,
      followUpIds,
      author: displayNameOf(message) || message.author?.username,
      authorId: message.author?.id,
      ...(isAmbientTurn && { addressed: false }),
      contentWithheld: conversationHasWithheldContent(conversation),
      repliedToWithheld,
    }),
  });
}

/** Runs the turn; null when all it came to was for deleted follow-ups. */
async function askAgent(turn: PreparedTurn): Promise<AgentResponse | null> {
  const { message, conversation, agentContext, timings } = turn;
  const { steering, statusTracker } = turn;
  const model = agentModel();
  const directive = respondToDirective(turn);

  timings.record("prompt", performance.now() - turn.promptStartedAt);
  console.log(timings.line(message.id));

  return runAgentTurn({
    triggerId: message.id,
    conversation,
    directive,
    steering,
    onEvent:
      statusTracker && ((event) => void statusTracker.handleEvent(event)),
    ask: (run) =>
      PrismService.generateAgentResponse({
        ...run,
        type: config.LANGUAGE_MODEL_TYPE || "",
        model: model || "",
        agentContext,
        maxTokens: 16_384, // Lupos text is ~1 sentence, but tool-call JSON (generate_audio compositions) can be 3-5K tokens
        // No temperature: agent turns leave sampling to Prism. Budget
        // (maxIterations / maxCostDollars) comes from resolveAgentTurnBudget,
        // the reasoning effort (thinkingLevel) from resolveAgentThinkingLevel.
        thinkingEnabled: true,
        username: message.author?.username || "unknown",
        // One cache routing key per channel: its turns share the frozen
        // session prefix but are a new Prism conversation each.
        ...(message.channelId && {
          promptCacheKey: `lupos:${message.channelId}`,
        }),
        ...AIService._getTraceParams(),
      }),
  });
}

/**
 * Freeze this request for the channel's piggyback session: the exact
 * conversation as sent (minus the ephemeral respond-to tail) plus the
 * RAW agent text — the Discord-posted copy gets chunked/uploaded and
 * would re-serialize differently on rebuild, busting the prefix.
 * Follow-ups folded into this turn and answered by it are frozen
 * after the conversation and before the reply, as Discord shows them,
 * so the next trigger doesn't re-read them as unanswered news.
 * A message a fold quoted changed while the turn ran: the frozen
 * copy would be stale, so the next request rebaselines instead.
 * Verbatim code appended to the post after this point (a banner, a
 * diff) would be missing from the frozen copy: rebaseline instead.
 * So is what a turn that broke off had said.
 */
function freezeTurn(
  turn: PreparedTurn,
  agentResponse: AgentResponse,
  generatedText: string,
  strippedPass: boolean,
) {
  const { session, steering, message } = turn;
  const appendsVerbatim =
    appendVerbatimCodeResults(
      generatedText ?? "",
      agentResponse.toolResults,
    ) !== (generatedText ?? "");
  if (
    session &&
    (steering?.quoteChanged ||
      strippedPass ||
      appendsVerbatim ||
      agentResponse.interrupted)
  ) {
    ChannelSessionCache.invalidate(session.channelId);
  } else if (session) {
    const answeredFolds = steering?.answeredFoldTurns() ?? [];
    ChannelSessionCache.commit({
      channelId: session.channelId,
      piggyback: session.piggyback,
      sentConversation: [
        ...turn.conversation,
        ...answeredFolds.map((fold) => fold.turn),
      ],
      envelopeMessageIds: [
        ...session.representedMessageIds,
        ...answeredFolds.map((fold) => fold.id),
      ],
      // A fold quotes what it points at in full: an edit or delete of
      // that message must retire the frozen copy too.
      quotedMessageIds: answeredFolds.flatMap((fold) =>
        fold.quotedId ? [fold.quotedId] : [],
      ),
      triggerMessageId: message.id,
      assistantText: generatedText || null,
      assistantName: (turn.bot?.username || "Lupos").replace(/\s+/g, ""),
      participantUserIds: turn.participantUserIds,
      // The session lives as long as the model that served this turn
      // keeps the prefix cached (Prism's promptCache).
      cacheExpiresAtMs: agentResponse.promptCache
        ? Date.parse(agentResponse.promptCache.expiresAt)
        : null,
    });
  }
}

/** The words as posted: pings defused, flagged words gone, code whole. */
function postableText(
  generatedText: string,
  toolResults: AgentResponse["toolResults"],
): string {
  // Sanitize the response
  generatedText = utilities.fixBareMentions(generatedText);
  generatedText = utilities.removeMentions(generatedText);
  generatedText = CensorService.removeFlaggedWords(generatedText);

  // Verbatim code outputs (display.kind === "code", e.g. ASCII banners,
  // hashes, diffs): guarantee a byte-perfect copy on Discord. Prism's
  // server-side {{tool_output}} substitution usually inlines it into the
  // reply text already — only append a fenced block when the reply
  // doesn't carry the exact payload. Appended AFTER sanitization so the
  // sanitizers can never mangle the verbatim text.
  return appendVerbatimCodeResults(generatedText, toolResults);
}

/** Asks the agent, and returns what is to be posted of its answer. */
export async function runReplyTurn(
  turn: PreparedTurn,
): Promise<GeneratedReply> {
  const { message } = turn;
  const isAmbientTurn = isAmbient(turn);
  // ── Single agent call — Prism handles personality + tools ─────
  const agentResponse = await askAgent(turn);

  if (!agentResponse) {
    console.log(
      `🗑️ [DiscordService] All ${message.id} came to was for follow-ups that are deleted: posting nothing.`,
    );
    return { ...NO_REPLY, passed: true };
  }
  if (agentResponse.interrupted) {
    console.warn(
      `⚠️ [DiscordService] The turn for ${message.id} broke off — posting only what it had finished.`,
    );
    // Nobody is waiting for an ambient turn's leftovers.
    if (isAmbientTurn) return NO_REPLY;
  }
  const spent: TurnUsage = {
    model: agentResponse.model,
    provider: agentResponse.provider,
    usage: agentResponse.usage,
    estimatedCost: agentResponse.estimatedCost,
  };
  let generatedText = agentResponse.text || "";

  // Drop any envelope scaffolding the model mimicked from its context
  // (<attached-reference-images>, <discord-message>, …) BEFORE the
  // session commit — a frozen assistant turn carrying scaffolding
  // teaches future turns that it's a valid reply shape. Scrubbed-empty
  // text with media still posts as a media-only reply downstream.
  generatedText = stripScaffoldingTags(generatedText);
  // …and reads like a regular's: no em-dash tells (ChatVoice).
  generatedText = withoutEmDashes(generatedText);

  // An unaddressed (ambient) turn that chose silence: nothing is posted
  // and nothing is committed to the channel session — the next trigger
  // slices from the old watermark as if this turn never ran.
  // An addressed turn answered with a reaction and nothing else ("GJ
  // lupos" gets a look, not a sentence): same as a pass, nothing is
  // committed, and replyMessage confirms the reaction landed.
  if (
    !isAmbientTurn &&
    isReactionOnlyReply(generatedText) &&
    !carriesMedia(agentResponse)
  ) {
    console.log(
      `🫡 [DiscordService] Answered ${message.id} with a reaction alone.`,
    );
    return { ...NO_REPLY, passed: true, reactionOnly: true, spent };
  }
  // A pass token beside media or code is stripped from what is posted,
  // so the frozen session would not match the channel: rebaseline.
  const strippedPass =
    !isAmbientTurn && /\[\[pass\]\]/i.test(generatedText ?? "");
  if (!isAmbientTurn) generatedText = withoutPassToken(generatedText);

  if (isAmbientTurn && isPassReply(generatedText)) {
    console.log(
      `🤐 [DiscordService] Stayed silent on unaddressed message ${message.id} (${generatedText.trim().slice(0, 40)}).`,
    );
    return { ...NO_REPLY, passed: true };
  }

  freezeTurn(turn, agentResponse, generatedText, strippedPass);
  generatedText = postableText(generatedText, agentResponse.toolResults);

  return {
    ...pictureOf(agentResponse),
    audioRef: audioOf(agentResponse),
    videoUrl: extractDisplayMediaUrl(agentResponse.toolResults, "video"),
    generatedText,
    spent,
    imageRuleParentIds: [
      ...new Set(turn.imageRuleRecords.map((record) => record.messageId)),
    ],
  };
}
