// ============================================================
// ReplyChunks — a long reply cut into Discord-sized messages
// ============================================================
// A cut falls where a reader would pause: a blank line, else a line, else
// a space. It never falls inside a link, a Discord token, inline code or
// an emoji. One that would fall inside a ||spoiler|| or a code block moves
// back to just before it; when the block outruns a whole message it is
// closed at the cut and reopened in the next, so every piece of a
// punchline stays hidden and every line of code stays code.
// ============================================================

import {
  characterBoundary,
  LINK_OR_TOKEN,
  MARKED_LINK,
} from "#root/utilities/strings.ts";

interface Span {
  start: number;
  end: number;
}

/** A spoiler or a code block, with what closes and reopens it at a cut. */
interface Block extends Span {
  opening: string;
  closing: string;
}

/** Fenced blocks (their language line in `head`) and inline spans. */
const CODE = /```(?<head>[\w+#.-]*\n)?[\s\S]*?(?:```|$)|`[^`\n]*`/g;
const SPOILER = /\|\|[\s\S]*?(?:\|\||$)/g;
/** What no cut may split, beside the marks of a code block. */
const WHOLE = new RegExp(
  `${MARKED_LINK}|${LINK_OR_TOKEN}|\\|\\||\`[^\`\\n]+\``,
  "g",
);

const spanOf = (match: RegExpExecArray): Span => ({
  start: match.index,
  end: match.index + match[0].length,
});

/** No language has so long a name; more would only take a message's room. */
const LANGUAGE_LIMIT = 40;

const reopenedHead = (head = "\n") =>
  head.length > LANGUAGE_LIMIT ? "\n" : head;

/** The reply's spoilers and code blocks, outermost first. */
function blocksOf(text: string): Block[] {
  const fences = [...text.matchAll(CODE)]
    .filter(([code]) => code.startsWith("```"))
    .map((match) => ({
      ...spanOf(match),
      opening: `\`\`\`${reopenedHead(match.groups?.head)}`,
      closing: "\n```",
    }));
  // Bars inside code are code, not a spoiler.
  const prose = text.replace(CODE, (code) => " ".repeat(code.length));
  const spoilers = [...prose.matchAll(SPOILER)].map((match) => ({
    ...spanOf(match),
    opening: "||",
    closing: "||",
  }));
  return [...spoilers, ...fences].sort((a, b) => a.start - b.start);
}

/** What no cut may split. A closing fence keeps the line break before it. */
function wholeOf(text: string, blocks: Block[]): Span[] {
  const fences = blocks
    .filter(({ opening }) => opening.startsWith("```"))
    .flatMap(({ start, end, opening }) => [
      { start, end: start + opening.length },
      { start: end - (text.at(end - 4) === "\n" ? 4 : 3), end },
    ]);
  return [...[...text.matchAll(WHOLE)].map(spanOf), ...fences];
}

const splitBy = (at: number) => (span: Span) =>
  span.start < at && at < span.end;

/**
 * The best place to cut at or below `at`. A pause in the first half of the
 * message is not worth taking: it would post a stub.
 */
function pauseBefore(
  text: string,
  whole: Span[],
  start: number,
  at: number,
): number {
  const earliest = start + (at - start) / 2;
  for (const pause of ["\n\n", "\n", " "]) {
    let from = at;
    while (from > earliest) {
      const cut = text.lastIndexOf(pause, from - pause.length) + pause.length;
      if (cut <= earliest) break;
      if (!whole.some(splitBy(cut))) return cut;
      from = cut - 1;
    }
  }
  const split = whole.find(splitBy(at));
  if (split && split.start > start) return split.start;
  const boundary = characterBoundary(text, at);
  if (boundary > start) return boundary;
  // One character that outruns a whole message: only its halves stay whole.
  const last = text.charCodeAt(at - 1);
  return last >= 0xd800 && last <= 0xdbff ? at - 1 : at;
}

/** Where the message that begins at `start` ends, and the blocks open there. */
function endOfMessage(
  text: string,
  { blocks, whole }: { blocks: Block[]; whole: Span[] },
  start: number,
  room: number,
): { cut: number; open: Block[] } {
  let at = start + room;
  for (;;) {
    const cut = at > start ? pauseBefore(text, whole, start, at) : start;
    // Not even one character fits beside the marks: it is cut without them.
    if (cut <= start) return { cut: start + room, open: [] };
    const open = blocks.filter(splitBy(cut));
    if (!open.length) return { cut, open };
    if (text.slice(start, open[0].start).trim()) {
      return { cut: open[0].start, open: [] };
    }
    const closing = open.reduce((sum, block) => sum + block.closing.length, 0);
    if (cut - start + closing <= room) return { cut, open };
    at = start + room - closing;
  }
}

/** The messages of a reply, cut one by one. Discord refuses blank ones. */
function* chunksOf(text: string, limit: number): Generator<string> {
  const blocks = blocksOf(text);
  const spans = { blocks, whole: wholeOf(text, blocks) };
  let start = 0;
  let reopened = "";
  while (reopened.length + text.length - start > limit) {
    const { cut, open } = endOfMessage(
      text,
      spans,
      start,
      limit - reopened.length,
    );
    const said = reopened + text.slice(start, cut);
    const closed = open.map(({ closing }) => closing).toReversed();
    // A cut after a line break already has the one a closing fence needs.
    const chunk =
      said.replace(/\n$/, closed[0]?.[0] === "\n" ? "" : "$&") +
      closed.join("");
    if (chunk.trim()) yield chunk;
    reopened = open.map(({ opening }) => opening).join("");
    // Marks that take most of a message would leave no room to get on.
    if (reopened.length > limit / 2) reopened = "";
    start = cut;
  }
  const rest = reopened + text.slice(start);
  if (rest.trim()) yield rest;
}

/** The reply as messages of at most `limit` characters. */
export function replyChunks(text: string, limit: number): string[] {
  const chunks = [...chunksOf(text, limit)];
  return chunks.length ? chunks : [text];
}

/** Cut like a long reply, so that no ||spoiler|| is left open. */
export function clipped(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const [first = ""] = chunksOf(text, limit - 1);
  return `${first}…`;
}
