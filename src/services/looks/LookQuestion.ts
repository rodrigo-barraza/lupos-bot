// ============================================================
// LookQuestion — one short question about looks to the fast model
// ============================================================

import config from "#root/config.ts";
import { fastModel } from "#root/services/FastModel.ts";
import PrismService from "#root/services/PrismService.ts";

const ANSWER_TIMEOUT_MS = 20_000;

/** The JSON object it answers with, or null when the answer is not one. */
export async function askAboutLooks({
  instructions,
  question,
  image,
  maxTokens,
}: {
  instructions: string;
  question: string;
  /** A picture the question is about, as a data: URI. */
  image?: string;
  maxTokens: number;
}): Promise<Record<string, unknown> | null> {
  const { text } = await PrismService.generateText({
    type: config.LANGUAGE_MODEL_TYPE || "",
    model: fastModel() || "",
    systemPrompt: instructions,
    messages: [
      { role: "user", content: question, ...(image && { images: [image] }) },
    ],
    maxTokens,
    thinkingEnabled: false,
    responseFormat: "json_object",
    timeoutMs: ANSWER_TIMEOUT_MS,
    username: "lupos",
  });
  try {
    const answer: unknown = JSON.parse(text ?? "");
    return answer && typeof answer === "object" && !Array.isArray(answer)
      ? (answer as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
