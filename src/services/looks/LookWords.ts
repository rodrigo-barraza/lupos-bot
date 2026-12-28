// ============================================================
// LookWords — a look put into the words a drawing is told
// ============================================================

import {
  LOOK_PARTS,
  liveTraits,
  type LookTrait,
  type PersonLook,
  strengthOf,
} from "#root/services/looks/LookRecord.ts";

/**
 * Text a member wrote, fit to stand in one line of a prompt or a message:
 * no line breaks, no marks that would format or ping.
 */
export function plainWords(text: string): string {
  return text
    .replace(/<(?:a?:\w+:|[@#][!&]?)\d+>/g, " ")
    .replace(/@(?=everyone|here)/gi, "")
    .replace(/[`*_~|<>\\"]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function wordsOf(trait: LookTrait, now: number): string {
  const hint = strengthOf(trait, now) === "hinted";
  if (hint) return `a small nod only, in a detail: ${trait.text}`;
  if (trait.part === "extras") return `also ${trait.text}`;
  return trait.effect === "replaces"
    ? `${trait.part}: ${trait.text}, in place of their own ${trait.part}`
    : `${trait.part}: their own, with ${trait.text}`;
}

/** The look as one line, or null when there is nothing to draw. */
export function lookLine(look: PersonLook, now = Date.now()): string | null {
  const traits = liveTraits(look, now);
  return traits.length
    ? traits.map((trait) => wordsOf(trait, now)).join("; ")
    : null;
}

/** Whether they are drawn as something else than the body in a picture. */
export function replacesBody(look: PersonLook, now = Date.now()): boolean {
  return liveTraits(look, now).some(
    (trait) =>
      trait.part === LOOK_PARTS[0] &&
      trait.effect === "replaces" &&
      strengthOf(trait, now) === "drawn",
  );
}
