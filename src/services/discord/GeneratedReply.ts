// ============================================================
// GeneratedReply — what an answer comes to, ready to be posted
// ============================================================
// The words, the picture, the recording and the clip of a turn, with what
// it cost, or the reason there is nothing to post.
// ============================================================

import type { AgentUsage } from "#root/types/prism.ts";
import type { AgentResponse } from "#root/services/discord/AgentTurn.ts";
import {
  type ImageRules,
  rulesFromToolResults,
} from "#root/services/discord/ImageRules.ts";
import { castFromToolResults } from "#root/services/looks/DrawingCasts.ts";
import { extractDisplayMediaUrl } from "#root/services/discord/TurnMedia.ts";

/** What an answer took, as Prism's reply states it. */
export interface TurnUsage {
  model?: string;
  provider?: string;
  usage: AgentUsage | null;
  estimatedCost: number | null;
}

/** Nothing to post. */
export const NO_REPLY = {
  generatedText: null,
  image: null,
  audioRef: null,
  videoUrl: null,
  imageUrl: null,
  imagePrompt: null,
} satisfies GeneratedReply;

/** What buildAndGenerateReply hands back to replyMessage. */
export interface GeneratedReply {
  generatedText: string | null;
  image: unknown;
  audioRef: string | null;
  videoUrl: string | null;
  imageUrl: string | null;
  imagePrompt: string | null;
  /** The in-world rules the posted picture keeps (ImageRules). */
  imageRules?: ImageRules | null;
  /** The ruled pictures' messages this turn's picture was drawn from. */
  imageRuleParentIds?: string[];
  /** The members drawn in the posted picture (DrawingCasts). */
  castUserIds?: string[];
  /** The model, tokens and cost of the turn, for the reply's metrics. */
  spent?: TurnUsage;
  /**
   * An ambient turn chose silence ([[pass]]), or whoever asked for what an
   * addressed one came to has deleted it: post nothing. The channel session
   * was not committed.
   */
  passed?: boolean;
  /**
   * An addressed turn whose whole answer is the reaction it sent: post no
   * words, but make sure the reaction is there (ReactionOnlyReply).
   */
  reactionOnly?: boolean;
}

/**
 * Pull the generation prompt out of an agent response's generate_image tool
 * call. Prism's /agent JSON path emits `{ name, args }` entries while the
 * declared client type is OpenAI-style `{ function: { name, arguments } }`
 * (JSON-encoded args) — accept both. The last call wins: its picture is
 * the one posted. Returns null when no generate_image call with a usable
 * prompt exists.
 */
export function extractGenerateImagePrompt(
  toolCalls: unknown[] | undefined,
): string | null {
  for (const rawToolCall of toolCalls?.toReversed() ?? []) {
    const toolCall = rawToolCall as {
      name?: string;
      args?: Record<string, unknown>;
      function?: { name?: string; arguments?: string };
    } | null;
    if (!toolCall) continue;

    // Prism /agent shape: { name, args }
    if (toolCall.name === "generate_image") {
      const promptArg = toolCall.args?.prompt;
      if (typeof promptArg === "string" && promptArg.trim()) {
        return promptArg.trim();
      }
    }

    // OpenAI-style shape: { function: { name, arguments: "<json>" } }
    if (toolCall.function?.name === "generate_image") {
      try {
        const parsedArgs = JSON.parse(toolCall.function.arguments || "{}") as {
          prompt?: unknown;
        };
        if (typeof parsedArgs.prompt === "string" && parsedArgs.prompt.trim()) {
          return parsedArgs.prompt.trim();
        }
      } catch {
        /* malformed tool-call arguments — ignore */
      }
    }
  }
  return null;
}

/**
 * The picture a turn's reply carries: the last one made (an earlier one
 * is a draft he corrected), with the prompt and rules of the drawing it
 * came from. A drawing that failed after it lends it neither. Tools that
 * only name a picture (emoji kitchen, QR codes, charts, GIF conversions)
 * count when no picture came with the turn itself; the raw-image tools
 * stamp both, and it is posted once.
 */
export function pictureOf(
  response: Pick<AgentResponse, "images" | "toolCalls" | "toolResults">,
): Pick<
  GeneratedReply,
  "image" | "imageUrl" | "imagePrompt" | "imageRules" | "castUserIds"
> {
  const last = response.images?.at(-1);
  // A streamed picture is a minio:// reference, resolved as it is posted.
  const image = last?.data ? Buffer.from(last.data, "base64") : null;
  const imageUrl = image ? null : last?.minioRef;
  if (!last || (!image && !imageUrl)) {
    return {
      image: null,
      imageUrl: extractDisplayMediaUrl(response.toolResults, "image"),
      imagePrompt: null,
      imageRules: null,
    };
  }
  const drawings =
    last.madeBy?.name === "generate_image"
      ? [last.madeBy]
      : (response.toolResults ?? []).filter(({ status }) => status !== "error");
  return {
    image,
    imageUrl: imageUrl ?? null,
    // The prompt names the attachment, so a later rebuild of the
    // conversation can say what the picture shows.
    imagePrompt:
      extractGenerateImagePrompt(drawings) ??
      extractGenerateImagePrompt(response.toolCalls),
    imageRules: rulesFromToolResults(drawings),
    castUserIds: castFromToolResults(drawings),
  };
}
