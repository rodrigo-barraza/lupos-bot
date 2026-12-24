// ============================================================
// ChatVoice — his replies read like a regular's, not a model's
// ============================================================
// Members mock the em-dash as the tell of an AI reply. His persona tells
// him not to write them; this makes sure, the way stripScaffoldingTags
// makes sure no envelope markup reaches the channel. Code (fenced or
// inline) and links are left exactly as written.
// ============================================================

import { WEB_ADDRESS } from "#root/utilities/strings.ts";

/** Code blocks, inline code and links: kept byte for byte. */
const PROTECTED = new RegExp(
  `\`\`\`[\\s\\S]*?\`\`\`|\`[^\`\\n]*\`|<?${WEB_ADDRESS}>?`,
  "g",
);

/** Stands in for a protected span while the prose around it is rewritten. */
const HOLD = (index: number) => `\uE000${index}\uE000`;

/**
 * Rewrite a reply's prose with `rewrite`, leaving its code and links as
 * written. The whole text is rewritten at once with each protected span
 * held by a placeholder, so line starts and ends are the text's own.
 */
export function rewriteProse(
  text: string,
  rewrite: (prose: string) => string,
): string {
  const held: string[] = [];
  const prose = text.replace(PROTECTED, (span) => {
    held.push(span);
    return HOLD(held.length - 1);
  });
  return rewrite(prose).replace(
    /\uE000(\d+)\uE000/g,
    (_, index: string) => held[Number(index)],
  );
}

/** The reply with every em-dash in its prose replaced, code and links untouched. */
export function withoutEmDashes(text: string): string {
  if (!text.includes("—")) return text;
  return rewriteProse(text, (prose) =>
    prose
      .replace(/[ \t]*—[ \t]*$/gm, "...")
      .replace(/^[ \t]*—[ \t]*/gm, "")
      .replace(/[ \t]*—[ \t]*/g, ", "),
  );
}
