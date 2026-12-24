/**
 * Transactions for everything that moves gold.
 *
 * One movement is many writes: wallets, ledger rows, and whatever the gold
 * was won or earned with. They are made in one MongoDB transaction, so a
 * crash or an outage between two of them leaves none. A receipt under the
 * movement's key, written in the same transaction and kept for good, makes
 * it happen once: whoever repeats the key gets the first outcome back.
 *
 * Nothing in here may wait for Discord: a transaction holds what it wrote
 * until it ends.
 */

import type {
  ClientSession,
  CreateIndexesOptions,
  Document,
  IndexSpecification,
} from "mongodb";
import utilities from "#root/utilities.ts";
import { getMongoDb } from "../commandUtils.ts";

/**
 * How long one transaction, and each look at a receipt, may take. A member
 * waits for it, and Discord takes no answer after fifteen minutes.
 */
export const GOLD_TIMEOUT_MS = 8_000;

/** Two first writes for one member collide once; more is another problem. */
const MAX_ATTEMPTS = 4;

/** What it says stays true after a failover. */
const MAJORITY = { w: "majority" } as const;

const PLAYER = { userId: 1, guildId: 1 } as const;
const UNIQUE = { unique: true };

/**
 * Every collection a transaction writes, with its indexes. They must exist
 * before the first transaction: creating one inside it can make it fail.
 */
const INDEXES: Record<
  string,
  [keys: IndexSpecification, options?: CreateIndexesOptions][]
> = {
  GoldReceipts: [[{ at: 1 }]],
  GoldWallets: [[PLAYER, UNIQUE], [{ guildId: 1, balance: -1 }]],
  GoldTransactions: [[{ guildId: 1, userId: 1, at: -1 }]],
  GoldActivityDaily: [[{ guildId: 1, userId: 1, day: 1 }, UNIQUE]],
  LuposGoldDailyActions: [[{ guildId: 1, targetId: 1, day: 1 }, UNIQUE]],
  LuposGoldRequesterDailyActions: [
    [{ guildId: 1, requesterId: 1, day: 1 }, UNIQUE],
  ],
  DeathRollUserStats: [
    [PLAYER, UNIQUE],
    [{ guildId: 1 }],
    [{ guildId: 1, mmr: -1 }],
  ],
  DeathRollGameHistory: [
    [{ gameId: 1 }, UNIQUE],
    [{ guildId: 1, season: 1 }],
    [{ guildId: 1, season: 1, winnerId: 1, loserId: 1 }],
    [{ guildId: 1, season: 1, loserId: 1 }],
    [{ endedAt: -1 }],
  ],
  DeathrollActiveGames: [[{ gameId: 1 }, UNIQUE]],
  DeathrollRoyaleActiveGames: [[{ gameId: 1 }, UNIQUE]],
  DeathRollRoyaleHistory: [[{ gameId: 1 }, UNIQUE]],
  LuposActiveHeists: [[{ heistId: 1 }, UNIQUE]],
  LuposHeistHistory: [[{ guildId: 1, endedAt: -1 }]],
  GuessWhoGameScore: [[PLAYER, UNIQUE]],
  ShockGameStatistics: [[PLAYER, UNIQUE]],
};

let prepared: Promise<unknown> | null = null;

async function createIndex(
  name: string,
  keys: IndexSpecification,
  options?: CreateIndexesOptions,
) {
  try {
    await getMongoDb()
      .collection(name)
      .createIndex(keys, { ...options, timeoutMS: GOLD_TIMEOUT_MS });
  } catch (error: unknown) {
    // Two first writes would make two wallets for one member without it.
    if (options?.unique) throw error;
    console.error(
      `[gold] Failed to ensure an index of ${name}:`,
      utilities.errorMessage(error),
    );
  }
}

/**
 * Rejects while a unique index is missing, and with it the transaction
 * that needed it; the next one tries again.
 */
function prepareCollections() {
  prepared ??= Promise.all(
    Object.entries(INDEXES).flatMap(([name, indexes]) =>
      indexes.map(([keys, options]) => createIndex(name, keys, options)),
    ),
  ).catch((error: unknown) => {
    prepared = null;
    throw error;
  });
  return prepared;
}

/**
 * Says in the log when this Mongo has no transactions: then no gold moves,
 * and each command only knows that its own part failed. Never rejects.
 */
export async function checkTransactions() {
  try {
    const hello = await getMongoDb().command(
      { hello: 1 },
      { timeoutMS: GOLD_TIMEOUT_MS },
    );
    if (hello.setName || hello.msg === "isdbgrid") return;
    console.error(
      "[gold] This MongoDB is a standalone server, which has no transactions: no gold will move, and no finished game or guess will be saved. Run it as a replica set (one member is enough).",
    );
  } catch (error: unknown) {
    console.error(
      "[gold] Could not ask MongoDB whether it has transactions:",
      utilities.errorMessage(error),
    );
  }
}

function isDuplicateKeyError(error: unknown) {
  return (error as { code?: number }).code === 11000;
}

/** Thrown inside a transaction to undo it, because a rule says no. */
export class GoldRefusal extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`refused: ${reason}`);
    this.reason = reason;
  }
}

/**
 * Runs `work` in one transaction: all of its writes, or none when it
 * throws. It may run more than once, so it must change nothing but Mongo,
 * and only with the session it is given, one call after the other.
 */
export async function inTransaction<Outcome>(
  work: (session: ClientSession) => Promise<Outcome>,
): Promise<Outcome> {
  await prepareCollections();
  for (let attempt = 1; ; attempt++) {
    const session = getMongoDb().client.startSession();
    try {
      return await session.withTransaction(work, {
        readConcern: { level: "snapshot" },
        writeConcern: MAJORITY,
        timeoutMS: GOLD_TIMEOUT_MS,
      });
    } catch (error: unknown) {
      // Someone else created the same document a moment ago. It exists
      // now, so the next attempt finds it instead of creating it.
      if (!isDuplicateKeyError(error) || attempt === MAX_ATTEMPTS) throw error;
    } finally {
      await session.endSession();
    }
  }
}

// ─── Receipts ─────────────────────────────────────────────────────────

interface Receipt extends Document {
  _id: string;
  at: Date;
  outcome?: unknown;
  /** The movement never happened, and this keeps it from ever doing so. */
  cancelled?: boolean;
}

const receipts = () => getMongoDb().collection<Receipt>("GoldReceipts");

/** Does `work` within a transaction unless `key` has its receipt already. */
export async function once<Outcome>(
  session: ClientSession,
  key: string,
  work: (session: ClientSession) => Promise<Outcome>,
): Promise<Outcome> {
  const receipt = await receipts().findOne({ _id: key }, { session });
  if (receipt?.cancelled) throw new Error(`${key} was cancelled`);
  if (receipt) return receipt.outcome as Outcome;
  const outcome = await work(session);
  // Of two that got here at once, one fails on this and starts over.
  await receipts().insertOne(
    { _id: key, at: new Date(), outcome },
    { session },
  );
  return outcome;
}

/**
 * Makes a movement of gold once, however often it is tried. Rejects when
 * it did not go through or its answer was lost; trying again is safe.
 */
export function settleOnce<Outcome>(
  key: string,
  work: (session: ClientSession) => Promise<Outcome>,
): Promise<Outcome> {
  return inTransaction((session) => once(session, key, work));
}

/**
 * `failed`: nothing happened, and nothing will. `unknown`: Mongo cannot be
 * asked, so it may have gone through.
 */
export type GoldFailure = "failed" | "unknown";

export type GoldAttempt<Outcome, Refusal extends string = never> =
  | ({ ok: true } & Outcome)
  | { ok: false; error: Refusal | GoldFailure };

/**
 * Finds out what became of a movement whose answer was lost, and fixes it:
 * either its receipt is there, or the one written here cancels it for good.
 */
export async function resolveUnanswered<Outcome>(
  key: string,
): Promise<GoldAttempt<Outcome>> {
  const options = { timeoutMS: GOLD_TIMEOUT_MS };
  try {
    await receipts().insertOne(
      { _id: key, at: new Date(), cancelled: true },
      { ...options, writeConcern: MAJORITY },
    );
    return { ok: false, error: "failed" };
  } catch (error: unknown) {
    if (!isDuplicateKeyError(error)) return { ok: false, error: "unknown" };
  }
  try {
    // A receipt that a failover could still take back says nothing yet.
    const receipt = await receipts().findOne(
      { _id: key },
      { ...options, readConcern: "majority", readPreference: "primary" },
    );
    if (!receipt) return { ok: false, error: "unknown" };
    return receipt.cancelled
      ? { ok: false, error: "failed" }
      : { ok: true, ...(receipt.outcome as Outcome) };
  } catch {
    return { ok: false, error: "unknown" };
  }
}

/**
 * Makes a movement a member asked for, and answers for good: after
 * `failed` or a refusal no gold moves any more. Never rejects.
 */
export async function tryOnce<Outcome, Refusal extends string = never>(
  key: string,
  work: (session: ClientSession) => Promise<Outcome>,
): Promise<GoldAttempt<Outcome, Refusal>> {
  try {
    return { ok: true, ...(await settleOnce(key, work)) };
  } catch (error: unknown) {
    if (error instanceof GoldRefusal) {
      return { ok: false, error: error.reason as Refusal };
    }
    console.error(`[gold] ${key} failed:`, utilities.errorMessage(error));
    return resolveUnanswered<Outcome>(key);
  }
}
