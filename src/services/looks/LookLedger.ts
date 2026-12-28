// ============================================================
// LookLedger — every attempt to change a look, and how it ended
// ============================================================
// An attempt is written down before it is decided and settled once: "kept"
// is claimed before the look is written, so a change that ran past its turn
// and was called off is never kept behind the reader's back.
// ============================================================

import { randomUUID } from "node:crypto";

import { ActionError } from "#root/services/discord/AgentActionGuards.ts";
import { DAY_MS, LOOK_LIMITS } from "#root/services/looks/LookRecord.ts";
import {
  type LookChange,
  lookChanges,
} from "#root/services/looks/LookStore.ts";

export type LookAttempt = Omit<LookChange, "_id" | "outcome" | "createdAt">;

const setOutcome = async (
  changeId: string,
  from: LookChange["outcome"],
  to: Partial<LookChange>,
) => {
  const { matchedCount } = await lookChanges().updateOne(
    { _id: changeId, outcome: from } as never,
    { $set: to } as never,
  );
  return matchedCount > 0;
};

/**
 * Decide an attempt and write its outcome down. `decide` works out the
 * change and returns how to write it; what it throws is why it was refused.
 */
export async function recordAttempt<Result>(
  attempt: LookAttempt,
  decide: () => Promise<() => Promise<Result>>,
): Promise<Result> {
  const _id = randomUUID();
  await lookChanges().insertOne({
    ...attempt,
    _id,
    outcome: "pending",
    createdAt: new Date(),
  } as never);
  let isClaimed = false;
  try {
    const write = await decide();
    isClaimed = await setOutcome(_id, "pending", { outcome: "kept" });
    if (!isClaimed) throw new ActionError(409, "it took too long");
    return await write();
  } catch (error: unknown) {
    const reason =
      error instanceof ActionError
        ? error.message
        : "something went wrong on Lupos's side";
    await setOutcome(_id, isClaimed ? "kept" : "pending", {
      outcome: "refused",
      reason,
    });
    throw error;
  }
}

/** Refuses a person whose messages changed looks often enough for a day. */
export async function assertWithinDailyLimit(
  requesterUserId: string,
  sourceMessageId: string,
): Promise<void> {
  const messageIds = await lookChanges().distinct("sourceMessageId", {
    requesterUserId,
    action: "tell",
    createdAt: { $gte: new Date(Date.now() - DAY_MS) },
  } as never);
  const others = messageIds.filter((id) => id !== sourceMessageId);
  if (others.length >= LOOK_LIMITS.changingMessagesPerDay) {
    throw new ActionError(
      429,
      `${LOOK_LIMITS.changingMessagesPerDay} messages a day is all anyone gets`,
    );
  }
}

/**
 * What a message's attempts came to, oldest first. One still being decided
 * is waited for, then called off, so the answer is final.
 */
export async function settledAttempts(
  sourceMessageId: string,
  { waitMs = 12_000, everyMs = 400 } = {},
): Promise<LookChange[]> {
  const read = () =>
    lookChanges()
      .find({ sourceMessageId } as never)
      .sort({ createdAt: 1 })
      .toArray() as unknown as Promise<LookChange[]>;
  const until = Date.now() + waitMs;
  let attempts = await read();
  while (
    attempts.some(({ outcome }) => outcome === "pending") &&
    Date.now() < until
  ) {
    await new Promise((resolve) => setTimeout(resolve, everyMs));
    attempts = await read();
  }
  const undecided = attempts.filter(({ outcome }) => outcome === "pending");
  if (!undecided.length) return attempts;
  for (const { _id } of undecided) {
    await setOutcome(_id, "pending", { outcome: "expired" });
  }
  return read();
}
