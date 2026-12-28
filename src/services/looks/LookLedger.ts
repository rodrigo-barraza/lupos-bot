// ============================================================
// LookLedger — every attempt to change a look, and how it ended
// ============================================================
// An attempt is written down before it is decided, without its words: they
// are nobody's to keep until they passed every check. It is claimed as
// "writing" before the look is written, so a change that ran past its turn
// and was called off is never kept behind the reader's back, and it is
// "kept" only once the look holds it.
// ============================================================

import { randomUUID } from "node:crypto";

import { ActionError } from "#root/services/discord/AgentActionGuards.ts";
import { DAY_MS, LOOK_LIMITS } from "#root/services/looks/LookRecord.ts";
import {
  type LookChange,
  lookChanges,
} from "#root/services/looks/LookStore.ts";
import { noteLookAttempt } from "#root/services/looks/LookTurns.ts";

export type LookAttempt = Omit<LookChange, "_id" | "outcome" | "createdAt">;

const setOutcome = async (
  changeId: string,
  from: LookChange["outcome"],
  to: Partial<LookChange>,
) => {
  const isKept = to.outcome === "writing" || to.outcome === "kept";
  const { matchedCount } = await lookChanges().updateOne(
    { _id: changeId, outcome: from } as never,
    { $set: to, ...(!isKept && { $unset: { look: "" } }) } as never,
  );
  return matchedCount > 0;
};

/** A look that holds stays kept, though the line then says it isn't sure. */
const confirmKept = (changeId: string) =>
  setOutcome(changeId, "writing", { outcome: "kept" }).catch((error: unknown) =>
    console.warn(
      `🪞 [LookLedger] A kept look was not written down as one: ${(error as Error)?.message ?? error}`,
    ),
  );

/**
 * Decide an attempt and write its outcome down. `decide` works out the
 * change and returns how to write it; what it throws is why it was refused.
 */
export async function recordAttempt<Result>(
  { look, ...attempt }: LookAttempt,
  decide: () => Promise<() => Promise<Result>>,
): Promise<Result> {
  const _id = randomUUID();
  await lookChanges().insertOne({
    ...attempt,
    _id,
    outcome: "pending",
    createdAt: new Date(),
  } as never);
  const { sourceMessageId } = attempt;
  let isClaimed = false;
  try {
    // Asked after it is written down: a receipt being read just now either
    // finds this attempt or has closed the turn already.
    if (sourceMessageId && !noteLookAttempt(sourceMessageId)) {
      throw new ActionError(409, "it came after his answer");
    }
    const write = await decide();
    isClaimed = await setOutcome(_id, "pending", {
      outcome: "writing",
      ...(look && { look }),
    });
    if (!isClaimed) throw new ActionError(409, "it took too long");
    const result = await write();
    await confirmKept(_id);
    return result;
  } catch (error: unknown) {
    const reason =
      error instanceof ActionError
        ? error.message
        : "something went wrong on Lupos's side";
    await setOutcome(_id, isClaimed ? "writing" : "pending", {
      outcome: "refused",
      reason,
    });
    throw error;
  }
}

/** What counts toward the limits: a refused attempt costs nobody anything. */
const COUNTED = { $in: ["pending", "writing", "kept"] };

/**
 * Refuses a person whose messages changed looks often enough for a day, and
 * a message that changed enough of them.
 */
export async function assertWithinLimits(
  requesterUserId: string,
  sourceMessageId: string,
): Promise<void> {
  const messageIds = await lookChanges().distinct("sourceMessageId", {
    requesterUserId,
    action: "tell",
    outcome: COUNTED,
    createdAt: { $gte: new Date(Date.now() - DAY_MS) },
  } as never);
  const others = messageIds.filter((id) => id !== sourceMessageId);
  if (others.length >= LOOK_LIMITS.changingMessagesPerDay) {
    throw new ActionError(
      429,
      `${LOOK_LIMITS.changingMessagesPerDay} messages a day is all anyone gets`,
    );
  }
  // This attempt is among them.
  const changes = await lookChanges().countDocuments({
    sourceMessageId,
    action: "tell",
    outcome: COUNTED,
  } as never);
  if (changes > LOOK_LIMITS.changesPerMessage) {
    throw new ActionError(
      429,
      `${LOOK_LIMITS.changesPerMessage} changes a message is all anyone gets`,
    );
  }
}

/**
 * What a message's attempts came to, oldest first. One still being decided
 * is waited for, then called off. One being written that long is left as it
 * is: whether it was kept is not known.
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
    attempts.some(({ outcome }) => /^(?:pending|writing)$/.test(outcome)) &&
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
