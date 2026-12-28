// ============================================================
// LookWithdrawals — messages deleted while a look is worked out
// ============================================================
// Checking a look or a photo takes seconds, and its message may be deleted
// meanwhile: what is kept already is taken out then (LookUpkeep), and what
// is not kept yet is refused here when it comes to be written.
// ============================================================

import { ActionError } from "#root/services/discord/AgentActionGuards.ts";
import BoundedMap from "#root/utilities/BoundedMap.ts";

const HOUR_MS = 60 * 60 * 1000;

const withdrawn = new BoundedMap<string, true>(5000, HOUR_MS);

export function noteWithdrawn(messageIds: string[]): void {
  for (const id of messageIds) withdrawn.set(id, true);
}

export const isWithdrawn = (messageId: string): boolean =>
  withdrawn.has(messageId);

export function assertStillPosted(messageIds: string[]): void {
  if (messageIds.some(isWithdrawn)) {
    throw new ActionError(410, "the message it came from was deleted");
  }
}

/** Test hook: no message was deleted. */
export function forgetWithdrawals(): void {
  withdrawn.clear();
}
