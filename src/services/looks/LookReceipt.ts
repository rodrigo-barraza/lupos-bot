// ============================================================
// LookReceipt — the small line that says what became of a look
// ============================================================
// Written from what the database holds after the turn, not from what he
// says: it is right when the turn ran out of time or he answered with a
// reaction alone, and no line means nothing was kept.
// ============================================================

import { settledAttempts } from "#root/services/looks/LookLedger.ts";
import type { LookChange } from "#root/services/looks/LookStore.ts";
import { closeLookTurn } from "#root/services/looks/LookTurns.ts";
import { plainWords } from "#root/services/looks/LookWords.ts";

/** The most lines about refusals; what was kept or still may be has them all. */
const MAX_REFUSALS = 5;

/** What a control that went through says, before the name. */
const DONE: Record<string, string> = {
  strike: "look struck, it won't come back",
  release: "look released",
  lock: "look locked",
  unlock: "look unlocked",
  clear: "look cleared",
  turn_off: "look erased and switched off",
  turn_on: "looks switched on again",
  remove_photo: "photo removed",
  under_18: "look erased and switched off",
};

function lineOf(change: LookChange): string {
  const { action, part, look, outcome, reason, subjectName: name } = change;
  if (outcome === "expired") return `look not kept: it took too long (${name})`;
  if (outcome === "writing") return `look not confirmed yet: ${name}`;
  if (outcome !== "kept") return `look not kept: ${reason} (${name})`;
  if (action !== "tell") {
    const what = action === "strike" && look ? `, ${look}` : "";
    return `${DONE[action] ?? "look changed"}: ${name}${what}`;
  }
  return look
    ? `look kept: ${name}, ${part}: ${look}`
    : `look removed: ${name}, ${part}`;
}

export function receiptOf(changes: LookChange[]): string | null {
  const isRefused = ({ outcome }: LookChange) =>
    outcome === "refused" || outcome === "expired";
  const told = new Set(changes.filter(isRefused).slice(-MAX_REFUSALS));
  const lines = new Set(
    changes
      .filter((change) => !isRefused(change) || told.has(change))
      .map((change) => `-# ${plainWords(lineOf(change))}`),
  );
  return lines.size ? [...lines].join("\n") : null;
}

/**
 * The lines for what this message asked of anyone's look, or null when it
 * asked for nothing. No look changes by it from here on. Never throws: a
 * receipt costs nobody an answer.
 */
export async function lookReceiptFor(
  sourceMessageId: string,
): Promise<string | null> {
  const hasAttempt = closeLookTurn(sourceMessageId);
  try {
    return receiptOf(await settledAttempts(sourceMessageId));
  } catch (error: unknown) {
    console.warn(
      `🪞 [LookReceipt] No receipt for ${sourceMessageId}: ${(error as Error)?.message ?? error}`,
    );
    return hasAttempt ? "-# look not confirmed: ask Lupos to show it" : null;
  }
}

const RECEIPT_LINE =
  /^[ \t]*-#[ \t]*(?:looks? (?:not kept|not confirmed|kept|removed|struck|released|locked|unlocked|cleared|erased|switched)|photo removed)\b.*$\n?/gim;

/** His words without lines that pass for a receipt: only the code writes one. */
export function withoutReceipts(text: string): string {
  return text.replace(RECEIPT_LINE, "").trimEnd();
}
