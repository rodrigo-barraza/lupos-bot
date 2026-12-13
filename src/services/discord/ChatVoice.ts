// ============================================================
// ChatVoice — his replies read like a regular's, not a model's
// ============================================================
// Members mock the em-dash as the tell of an AI reply. His persona tells
// him not to write them; this makes sure, the way stripScaffoldingTags
// makes sure no envelope markup reaches the channel. Code (fenced or
// inline) and links are left exactly as written.
// ============================================================

/** Code blocks, inline code and links: kept byte for byte. */
const PROTECTED = /```[\s\S]*?```|`[^`\n]*`|<?https?:\/\/[^\s>]+>?/g;

/** One run of prose with its em-dashes turned into commas. */
function proseWithoutEmDashes(prose: string): string {
  return prose
    .replace(/\s*—\s*$/gm, "...")
    .replace(/^\s*—\s*/gm, "")
    .replace(/\s*—\s*/g, ", ");
}

/** The reply with every em-dash in its prose replaced, code and links untouched. */
export function withoutEmDashes(text: string): string {
  if (!text.includes("—")) return text;
  let result = "";
  let last = 0;
  for (const match of text.matchAll(PROTECTED)) {
    result += proseWithoutEmDashes(text.slice(last, match.index)) + match[0];
    last = match.index! + match[0].length;
  }
  return result + proseWithoutEmDashes(text.slice(last));
}
