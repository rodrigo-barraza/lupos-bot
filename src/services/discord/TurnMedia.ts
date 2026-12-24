// ============================================================
// TurnMedia — what an agent turn made, besides its words
// ============================================================
// Tools hand back pictures, clips, recordings and verbatim code in their
// results. Whoever asks whether a turn finished something, and whoever
// posts it, reads them here.
// ============================================================

interface ToolResult {
  name?: string;
  result?: unknown;
  status?: string;
}

/** The parts of a turn's outcome that can hold something it made. */
interface TurnOutcome {
  images?: unknown[];
  audioRef?: string | null;
  toolResults?: ToolResult[];
}

/**
 * Append verbatim `kind: "code"` tool outputs (ASCII banners, hashes,
 * diffs — anything tagged with a self-describing code display by
 * tools-service) as fenced blocks when the reply text doesn't already
 * contain the exact payload. Small models corrupt whitespace-exact text
 * when retyping it; the tool result is the source of truth. Oversized
 * payloads are skipped — they wouldn't survive Discord's 2000-char
 * message limit inside a single fence anyway.
 */
const MAX_INLINE_CODE_CHARS = 1500;
export function appendVerbatimCodeResults(
  text: string,
  toolResults: ToolResult[] | undefined,
): string {
  if (!toolResults?.length) return text;
  let output = text;
  for (const toolResult of toolResults) {
    const resultObject =
      toolResult.result && typeof toolResult.result === "object"
        ? (toolResult.result as Record<string, unknown>)
        : null;
    const display = resultObject?.display as
      | { kind?: string; sourceField?: string; language?: string }
      | undefined;
    if (display?.kind !== "code" || !display.sourceField) continue;
    const codeText = resultObject?.[display.sourceField];
    if (typeof codeText !== "string" || !codeText.trim()) continue;
    // Already present verbatim (the model used the {{tool_output}} token
    // and Prism substituted it, or copied it correctly) — nothing to add.
    if (output.includes(codeText.trim())) continue;
    if (codeText.length > MAX_INLINE_CODE_CHARS) continue;
    const fenceLanguage =
      display.language && display.language !== "text" ? display.language : "";
    output = `${output}\n\`\`\`${fenceLanguage}\n${codeText.replace(/\s+$/, "")}\n\`\`\``;
  }
  return output;
}

/**
 * Pull a media URL out of tool results tagged with a self-describing
 * display envelope of the given kind — `video` (e.g. trim_video's MinIO
 * downloadUrl) or `image` (e.g. emoji kitchen, QR codes, GIF conversions).
 * The LAST match wins — Discord replies carry at most one attachment per
 * kind, and a second one is the first one corrected. The send path
 * (ReplyMedia) downloads the URL and attaches it.
 */
export function extractDisplayMediaUrl(
  toolResults: ToolResult[] | undefined,
  kind: "video" | "image",
): string | null {
  for (const toolResult of toolResults?.toReversed() ?? []) {
    const resultObject =
      toolResult.result && typeof toolResult.result === "object"
        ? (toolResult.result as Record<string, unknown>)
        : null;
    const display = resultObject?.display as
      | { kind?: string; url?: string }
      | undefined;
    if (display?.kind === kind && typeof display.url === "string") {
      return display.url;
    }
  }
  return null;
}

/**
 * The recording a turn's reply carries: its own, else the last one a tool
 * made. Tracker sessions emit preview renders before the final one, and
 * the reply describes the most recent.
 */
export function audioOf({
  audioRef,
  toolResults,
}: Pick<TurnOutcome, "audioRef" | "toolResults">): string | null {
  if (audioRef) return audioRef;
  const made = (toolResults ?? [])
    .map(({ result }) => (result as { audioRef?: string } | null)?.audioRef)
    .filter((ref) => !!ref);
  return made.at(-1) ?? null;
}

/**
 * Whether a turn brought back something to post besides its words: a
 * drawing, audio, a clip, a display image or a code result. A reaction-only
 * answer never throws one away (a turn can finish a drawing and answer a
 * folded "thanks" with a reaction), nor does a turn that broke off.
 */
export function carriesMedia(turn: TurnOutcome): boolean {
  return (
    (turn.images?.length ?? 0) > 0 ||
    !!audioOf(turn) ||
    !!extractDisplayMediaUrl(turn.toolResults, "video") ||
    !!extractDisplayMediaUrl(turn.toolResults, "image") ||
    // A finished code result (a diff, an ASCII banner) is posted verbatim.
    appendVerbatimCodeResults("", turn.toolResults) !== ""
  );
}
