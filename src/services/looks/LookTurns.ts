// ============================================================
// LookTurns — the turns under way that may change a look
// ============================================================
// A look changes only while the turn that was asked for it is answering.
// Once its receipt is read the turn is closed: a tool call that comes late
// is refused, so nothing is kept that no line told of.
// ============================================================

import type { Message } from "discord.js";

interface LookTurn {
  trigger: Message;
  /** The follow-ups by the same author he has read in this turn. */
  followUps: () => Message[];
  hasAttempt: boolean;
}

/** By the id of the message the turn answers. */
const openTurns = new Map<string, LookTurn>();

export function openLookTurn(
  trigger: Message,
  followUps: () => Message[] = () => [],
): void {
  openTurns.set(trigger.id, { trigger, followUps, hasAttempt: false });
}

/** Ends it. Returns whether it tried to change a look. */
export function closeLookTurn(triggerId: string): boolean {
  const hasAttempt = openTurns.get(triggerId)?.hasAttempt ?? false;
  openTurns.delete(triggerId);
  return hasAttempt;
}

/** Notes a try to change a look; false when the turn is over. */
export function noteLookAttempt(triggerId: string): boolean {
  const turn = openTurns.get(triggerId);
  if (turn) turn.hasAttempt = true;
  return Boolean(turn);
}

const longWordsOf = (text: string): Set<string> =>
  new Set(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);

/**
 * The message of the turn a look was told in: the one that shares the most
 * words with it, the later of two alike. Deleting that one takes the look
 * back, and deleting another leaves it.
 */
export function messageTelling(triggerId: string, look: string): string {
  const turn = openTurns.get(triggerId);
  if (!turn) return triggerId;
  const words = longWordsOf(look);
  let told = { id: triggerId, shared: -1 };
  for (const message of [turn.trigger, ...turn.followUps()]) {
    const said = longWordsOf(message.cleanContent || message.content || "");
    const shared = [...words].filter((word) => said.has(word)).length;
    if (shared >= told.shared) told = { id: message.id, shared };
  }
  return told.id;
}
