// ============================================================
// traceIds — one Prism trace per message he works on
// ============================================================
// Captions for a message start when it is accepted, often while another
// member's answer is still being written. The trace belongs to the
// message, not to whoever's turn is running, so those requests and the
// answer they serve share one trace.
// ============================================================

import crypto from "node:crypto";

const traceIds = new WeakMap<object, string>();

/** The message's trace id, the same one each time it is asked for. */
export function traceIdOf(message: object): string {
  let traceId = traceIds.get(message);
  if (!traceId) {
    traceId = crypto.randomUUID();
    traceIds.set(message, traceId);
  }
  return traceId;
}
