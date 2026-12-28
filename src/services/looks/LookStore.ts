// ============================================================
// LookStore — where looks, their changes and what he noticed are kept
// ============================================================
// PersonLooks holds one look per member and server. PersonLookChanges
// holds every attempt to change one with its outcome: the line under his
// reply and the daily limit are read from it, never from what he says.
// PersonLookObservations holds the remarks he noticed, for 30 days.
// ============================================================

import type { Collection, Document } from "mongodb";

import MongoService from "#root/services/MongoService.ts";
import { ActionError } from "#root/services/discord/AgentActionGuards.ts";
import DiscordState from "#root/services/discord/DiscordState.ts";
import {
  emptyLook,
  isBlankLook,
  type LookEffect,
  type LookPart,
  type PersonLook,
} from "#root/services/looks/LookRecord.ts";
import { isDuplicateKeyError } from "#root/utilities/MongoErrors.ts";

/**
 * "pending" while it is being decided, "expired" when that took too long;
 * "writing" while the look is written.
 */
export type LookOutcome =
  | "pending"
  | "writing"
  | "kept"
  | "refused"
  | "expired";

export interface LookChange {
  _id: string;
  guildId: string;
  /** Whose look it is. */
  userId: string;
  subjectName: string;
  /** Null for a change he made himself. */
  requesterUserId: string | null;
  sourceMessageId: string | null;
  channelId: string | null;
  action: string;
  part?: LookPart;
  /** What it looks like: only while kept, and gone once that is erased. */
  look?: string;
  effect?: LookEffect;
  outcome: LookOutcome;
  reason?: string;
  createdAt: Date;
}

export interface LookObservation {
  guildId: string;
  aboutUserId: string;
  authorId: string;
  messageId: string;
  channelId: string;
  remark: string;
  /** When the message was posted. */
  saidAt: Date;
  createdAt: Date;
  /** When a nightly change last weighed it. */
  consideredAt: Date | null;
}

type Keyed<Row> = Collection<Row & Document>;

const collection = <Row>(name: string) =>
  MongoService.getDb("local").collection(name) as unknown as Keyed<Row>;

export const looks = () => collection<PersonLook>("PersonLooks");
export const lookChanges = () => collection<LookChange>("PersonLookChanges");
export const lookObservations = () =>
  collection<LookObservation>("PersonLookObservations");

/**
 * Refuses what came from a message deleted while it was checked: what is
 * kept already is taken out as that happens (LookUpkeep), and this isn't yet.
 */
export function assertStillPosted(messageIds: string[]): void {
  if (messageIds.some((id) => DiscordState.isMessageCancelled(id))) {
    throw new ActionError(410, "the message it came from was deleted");
  }
}

const lookOf = (found: (PersonLook & Document) | null) => {
  if (!found) return null;
  const { _id, ...look } = found;
  return look as PersonLook;
};

export async function readLook(
  guildId: string,
  userId: string,
): Promise<PersonLook> {
  const found = await looks().findOne({ guildId, userId });
  return (
    lookOf(found as (PersonLook & Document) | null) ??
    emptyLook(guildId, userId)
  );
}

export async function readLooks(
  guildId: string,
  userIds: string[],
): Promise<Map<string, PersonLook>> {
  const found = await looks()
    .find({ guildId, userId: { $in: userIds } } as never)
    .toArray();
  return new Map(
    found.map((document) => {
      const look = lookOf(document as unknown as PersonLook & Document)!;
      return [look.userId, look];
    }),
  );
}

const WRITE_ATTEMPTS = 5;

/**
 * Change a look as it stands when it is written: a change that loses the
 * race to another is worked out again on what the other left. What `change`
 * throws ends it with nothing written.
 */
export async function updateLook(
  guildId: string,
  userId: string,
  change: (look: PersonLook) => PersonLook,
): Promise<PersonLook> {
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    const before = await readLook(guildId, userId);
    const after = { ...change(before), revision: before.revision + 1 };
    if (before.revision === 0) {
      if (isBlankLook(after)) return before;
      try {
        await looks().insertOne({ ...after } as never);
        return after;
      } catch (error: unknown) {
        if (!isDuplicateKeyError(error)) throw error;
        continue;
      }
    }
    const { matchedCount } = await looks().updateOne(
      { guildId, userId, revision: before.revision } as never,
      { $set: after } as never,
    );
    if (matchedCount) return after;
  }
  throw new Error(`The look of ${userId} kept changing while it was written`);
}

/**
 * What else is kept of an erased look: its words in the list of changes and
 * the remarks noticed about the person.
 */
export async function forgetTracesOf(
  guildId: string,
  userId: string,
): Promise<void> {
  await Promise.all([
    lookChanges().updateMany(
      { guildId, userId } as never,
      { $unset: { look: "" } } as never,
    ),
    lookObservations().deleteMany({ guildId, aboutUserId: userId } as never),
  ]);
}

/** Everything kept about a person's look, and what they said of others'. */
export async function forgetPerson(
  guildId: string,
  userId: string,
): Promise<void> {
  await looks().deleteOne({ guildId, userId } as never);
  await forgetTracesOf(guildId, userId);
  await lookObservations().deleteMany({ guildId, authorId: userId } as never);
}
