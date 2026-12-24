/**
 * Persistence for Deathroll Royale: crash-safe snapshots of in-flight
 * games, the finished-game history collection, and boot reconciliation.
 *
 * Royale games are not resumed after a restart (too much live collector
 * state) — reconciliation marks the game message as interrupted and
 * refunds every player's wager so no gold is ever eaten by a redeploy. A
 * royale that was already won is paid out instead.
 */

import type { Client } from "discord.js";
import utilities from "#root/utilities.ts";
import config from "#root/config.ts";
import { getDeathrollDb } from "./repository.ts";
import {
  payPot,
  returnAbandonedStakes,
  returnStakes,
  takeStake,
} from "../gold/goldEscrow.ts";
import {
  closeInterruptedMessage,
  createSnapshotStore,
} from "../gold/gameSnapshots.ts";
import { computeRoyalePot } from "../gold/goldMath.ts";
import { settleGold } from "../gold/settlement.ts";
import type { RoyalePlayer, RoyaleState } from "./royale.ts";
import { ROYALE_HISTORY_COLLECTION } from "./types.ts";

const ACTIVE_ROYALES_COLLECTION = "DeathrollRoyaleActiveGames";

let royaleIndexesEnsured = false;

function getActiveRoyalesCollection() {
  const collection = getDeathrollDb().collection(ACTIVE_ROYALES_COLLECTION);
  if (!royaleIndexesEnsured) {
    royaleIndexesEnsured = true;
    Promise.all([
      collection.createIndex({ gameId: 1 }, { unique: true }),
      getDeathrollDb()
        .collection(ROYALE_HISTORY_COLLECTION)
        .createIndex({ gameId: 1 }, { unique: true }),
    ]).catch((err: unknown) =>
      console.error(
        "Failed to ensure royale indexes:",
        utilities.errorMessage(err),
      ),
    );
  }
  return collection;
}

// ─── Snapshots ────────────────────────────────────────────────────────

/** What a restart needs: who's in, what they wagered, where the message is. */
interface RoyaleSnapshot {
  gameId: string;
  guildId: string;
  channelId: string;
  currentMessageId: string | null;
  hostId: string;
  wager: number;
  phase: string;
  players: RoyalePlayer[];
  /** Set once the royale is won: saved and paid, also after a restart. */
  result?: RoyaleRecord;
  updatedAt: number;
}

const snapshots = createSnapshotStore<RoyaleSnapshot>(
  "royale",
  "gameId",
  getActiveRoyalesCollection,
);

function buildRoyaleSnapshot(
  gameId: string,
  state: RoyaleState,
): RoyaleSnapshot {
  return {
    gameId,
    guildId: state.guildId,
    channelId: state.channelId,
    currentMessageId: state.currentMessageId,
    hostId: state.hostId,
    wager: state.wager,
    phase: state.phase,
    players: [...state.players],
    updatedAt: Date.now(),
  };
}

/** Upserts the snapshot of a royale. Never rejects; need not be awaited. */
export function persistRoyaleSnapshot(gameId: string, state: RoyaleState) {
  return snapshots.save(gameId, buildRoyaleSnapshot(gameId, state));
}

// ─── Entry Fees ───────────────────────────────────────────────────────

/** Takes one entry fee; a no-op in a free royale. */
export async function takeEntry(
  state: RoyaleState,
  player: RoyalePlayer & { stakeKey: string },
  gameId: string,
) {
  const { userId, stakeKey, username, displayName } = player;
  if (state.wager <= 0) return { ok: true } as const;
  return takeStake(
    state.guildId,
    { userId, stakeKey, amount: state.wager },
    "royale_wager",
    "royale_refund",
    { userInfo: { username, displayName }, meta: { gameId } },
  );
}

/** Gives one player's entry back. Resolves with whether it went through. */
export function returnEntry(
  state: RoyaleState,
  player: RoyalePlayer,
  gameId: string,
  cause: string,
) {
  return settleGold(`royale entry ${player.stakeKey ?? player.userId}`, () =>
    returnStakes(state.guildId, [player], state.wager, "royale_refund", {
      gameId,
      cause,
    }),
  );
}

// ─── Settlement ───────────────────────────────────────────────────────

function buildRoyaleRecord(
  gameId: string,
  state: RoyaleState,
  winnerId: string,
) {
  const now = Date.now();
  return {
    gameId,
    guildId: state.guildId,
    channelId: state.channelId,
    hostId: state.hostId,
    startingNumber: state.startingNumber,
    wager: state.wager,
    pot: computeRoyalePot(state.wager, state.players.length),
    players: state.players.map(({ userId, username, displayName }) => ({
      userId,
      username,
      displayName,
    })),
    placements: [winnerId, ...state.eliminated.map((e) => e.userId).reverse()],
    winnerId,
    rolls: state.rolls,
    totalRolls: state.rolls.length,
    rounds: state.round,
    startedAt: state.startedAt,
    endedAt: now,
    duration: state.startedAt ? now - state.startedAt : null,
    season: config.DEATHROLL_SEASON,
  };
}

type RoyaleRecord = ReturnType<typeof buildRoyaleRecord>;

/**
 * Pays a won royale and records it. Every step is safe to repeat, and the
 * snapshot goes last. Throws when Mongo did not take all of it.
 */
async function payRoyale(stakes: RoyalePlayer[], record: RoyaleRecord) {
  const { gameId, guildId, winnerId, pot, wager } = record;
  await payPot(
    guildId,
    stakes,
    {
      userId: winnerId,
      userInfo: record.players.find((player) => player.userId === winnerId),
    },
    pot,
    "royale_pot",
    { gameId, wager },
  );
  try {
    await getDeathrollDb()
      .collection(ROYALE_HISTORY_COLLECTION)
      .insertOne({ ...record });
  } catch (error: unknown) {
    // The unique gameId index: this royale is already recorded.
    if ((error as { code?: number }).code !== 11000) throw error;
  }
  await snapshots.remove(gameId);
}

/**
 * Settles a won royale. The result is written down before the pot moves, so
 * a restart in between finishes the payment instead of refunding everyone.
 * Resolves with whether the pot is paid; when not, it is retried.
 */
export function settleRoyale(
  gameId: string,
  state: RoyaleState,
  winnerId: string,
): Promise<boolean> {
  const result = buildRoyaleRecord(gameId, state, winnerId);
  return settleGold(`royale ${gameId}`, async () => {
    const written = await snapshots.save(gameId, {
      ...buildRoyaleSnapshot(gameId, state),
      // The game is over: there is nothing left on its message to interrupt.
      currentMessageId: null,
      result,
    });
    if (!written) throw new Error("result not written down");
    await payRoyale(state.players, result);
  });
}

/**
 * Returns every wager of a royale nobody won. Resolves with whether the
 * refund went through; when not, it is retried.
 */
export function refundRoyale(
  gameId: string,
  { guildId, wager, players }: Pick<
    RoyaleState,
    "guildId" | "wager" | "players"
  >,
  cause: string,
): Promise<boolean> {
  return settleGold(`voided royale ${gameId}`, async () => {
    await returnStakes(guildId, players, wager, "royale_refund", {
      gameId,
      cause,
    });
    await snapshots.remove(gameId);
  });
}

// ─── Boot Reconciliation ──────────────────────────────────────────────

/** Resolves with whether the royale's gold is settled. */
async function reconcileRoyale(client: Client, doc: RoyaleSnapshot) {
  const { gameId, wager, result } = doc;
  if (result) {
    return settleGold(`royale ${gameId}`, () => payRoyale(doc.players, result));
  }
  const refunded = await refundRoyale(gameId, doc, "restart");
  const refundLine = refunded
    ? " All wagers have been refunded."
    : " All wagers are on their way back.";
  await closeInterruptedMessage(
    client,
    doc,
    `⚠️ This royale was interrupted by a bot restart.${wager > 0 ? refundLine : ""}`,
  );
  if (!refunded) await snapshots.markAnnounced(gameId);
  return refunded;
}

/**
 * On boot: sweep royales interrupted by a restart, then return the wagers
 * no snapshot accounts for. One bad doc never aborts the loop.
 */
export async function reconcileInterruptedRoyales(client: Client) {
  await settleGold("the interrupted royales", async () => {
    const docs = await snapshots.fetchInterrupted();
    if (docs.length > 0) {
      console.log(
        `⚔️ [royale] Reconciling ${docs.length} interrupted royale${docs.length !== 1 ? "s" : ""} after restart`,
      );
    }
    const unpaid = new Set<string>();
    for (const doc of docs) {
      const settled = await reconcileRoyale(client, doc).catch(
        (err: unknown) => {
          console.error(
            `[royale] Error reconciling ${doc.gameId}:`,
            utilities.errorMessage(err),
          );
          return false;
        },
      );
      if (settled) continue;
      for (const { stakeKey } of doc.players) {
        if (stakeKey) unpaid.add(stakeKey);
      }
    }
    await returnAbandonedStakes("royale_wager", "royale_refund", unpaid);
  });
}
