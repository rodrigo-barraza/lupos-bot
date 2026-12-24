/**
 * Crash-safe persistence for in-flight deathroll games.
 *
 * Every state change upserts a compact snapshot to the
 * `DeathrollActiveGames` collection; the doc is deleted when the game
 * resolves (result saved, declined, or expired). On boot,
 * `reconcileInterruptedGames` sweeps leftover docs: it marks the game
 * message as interrupted, applies any pending timeout, and saves the
 * result when the outcome was already determined (DoN-pending phase) or
 * returns the wagers when it was not.
 */

import type { Client } from "discord.js";
import utilities from "#root/utilities.ts";
import { tryTimeoutMember } from "../commandUtils.ts";
import { returnAbandonedStakes, returnStakes } from "../gold/goldEscrow.ts";
import type { Stake } from "../gold/goldEscrow.ts";
import {
  closeInterruptedMessage,
  createSnapshotStore,
} from "../gold/gameSnapshots.ts";
import { settleGold } from "../gold/settlement.ts";
import { saveGameResult } from "./gameResult.ts";
import { getDeathrollDb } from "./repository.ts";
import type {
  DeathrollGameSnapshot,
  GamePhase,
  GameResult,
  GameState,
  PendingTimeoutData,
} from "./types.ts";

const ACTIVE_GAMES_COLLECTION = "DeathrollActiveGames";

let activeGamesIndexEnsured = false;

function getActiveGamesCollection() {
  const collection = getDeathrollDb().collection(ACTIVE_GAMES_COLLECTION);
  if (!activeGamesIndexEnsured) {
    activeGamesIndexEnsured = true;
    collection
      .createIndex({ gameId: 1 }, { unique: true })
      .catch((err: unknown) =>
        console.error(
          "Failed to ensure DeathrollActiveGames index:",
          utilities.errorMessage(err),
        ),
      );
  }
  return collection;
}

const snapshots = createSnapshotStore<DeathrollGameSnapshot>(
  "deathroll",
  "gameId",
  getActiveGamesCollection,
);

// ─── Snapshot Building & Writing ──────────────────────────────────────

/** What a snapshot adds once the outcome is determined. */
interface OutcomeExtras {
  pendingTimeout?: PendingTimeoutData;
  pendingResult?: GameResult;
}

/**
 * Builds the compact snapshot document for an in-flight game.
 * Pure — exported for unit tests.
 */
export function buildGameSnapshot(
  gameId: string,
  guildId: string,
  game: GameState,
  phase: GamePhase,
  extras?: OutcomeExtras,
): DeathrollGameSnapshot {
  const snapshot: DeathrollGameSnapshot = {
    gameId,
    guildId,
    channelId: game.channelId,
    messageId: game.messageId,
    currentMessageId: game.currentMessageId,
    initiator: game.initiator,
    initiatorName: game.initiatorName,
    opponent: game.opponent,
    opponentName: game.opponentName,
    currentTurn: game.currentTurn,
    currentMax: game.currentNumber,
    startingNumber: game.startingNumber,
    timeoutMultiplier: game.timeoutMultiplier || 1,
    wager: game.wager || 0,
    stakes: [...(game.stakes ?? [])],
    phase,
    rolls: [...game.rolls],
    startedAt: game.startedAt,
    updatedAt: Date.now(),
  };
  if (extras?.pendingTimeout) snapshot.pendingTimeout = extras.pendingTimeout;
  if (extras?.pendingResult) snapshot.pendingResult = extras.pendingResult;
  return snapshot;
}

/**
 * Upserts the snapshot for a game. Never rejects and need not be awaited;
 * resolves with whether it was written, for the caller whose next step
 * depends on it.
 */
export function persistGameSnapshot(
  gameId: string,
  guildId: string,
  game: GameState,
  phase: GamePhase,
  extras: OutcomeExtras = {},
): Promise<boolean> {
  // pendingTimeout/pendingResult are cleared unless re-provided so a
  // phase rollback (e.g. DoN accepted) can't leave stale outcome data.
  const stale = (["pendingTimeout", "pendingResult"] as const).filter(
    (field) => !extras[field],
  );
  return snapshots.save(
    gameId,
    buildGameSnapshot(gameId, guildId, game, phase, extras),
    stale,
  );
}

/**
 * Deletes the snapshot for a resolved game (result saved, declined, or
 * expired). Never rejects.
 */
export function deleteGameSnapshot(gameId: string): Promise<boolean> {
  return snapshots.remove(gameId);
}

// ─── Boot Reconciliation ──────────────────────────────────────────────

/**
 * Rebuilds a GameState from a snapshot so saveGameResult can record it.
 */
function snapshotToGameState(doc: DeathrollGameSnapshot): GameState {
  return {
    initiator: doc.initiator,
    initiatorName: doc.initiatorName,
    opponent: doc.opponent,
    opponentName: doc.opponentName,
    targetUserId: null,
    currentNumber: doc.currentMax,
    currentTurn: doc.currentTurn,
    messageId: doc.messageId,
    channelId: doc.channelId,
    startingNumber: doc.startingNumber,
    rolls: doc.rolls || [],
    startedAt: doc.startedAt,
    currentMessageId: doc.currentMessageId,
    timeoutMultiplier: doc.timeoutMultiplier || 1,
    wager: doc.wager || 0,
    stakes: snapshotStakes(doc),
  };
}

function snapshotStakes(doc: DeathrollGameSnapshot): Stake[] {
  if (doc.stakes) return doc.stakes;
  return [doc.initiator, doc.opponent]
    .filter((userId) => userId !== null)
    .map((userId) => ({ userId }));
}

/** Applies the timeout of a loser whose DoN offer never resolved. */
async function applyInterruptedTimeout(
  client: Client,
  guildId: string,
  { loserId, timeoutDuration }: PendingTimeoutData,
) {
  const guild = await client.guilds.fetch(guildId).catch(() => null);
  const member = await guild?.members.fetch(loserId).catch(() => null);
  if (!member) return;
  const result = await tryTimeoutMember(
    member,
    timeoutDuration,
    `Lost a deathroll game (${timeoutDuration / 60000}min) — applied after bot restart`,
  );
  if (!result.ok) {
    console.warn(
      `[deathroll] Could not apply post-restart timeout to ${loserId}: ${result.error}`,
    );
  }
}

/**
 * Closes one interrupted game. Resolves with whether its gold is settled;
 * when not, the snapshot stays for the retries and the next start.
 */
async function reconcileGame(client: Client, doc: DeathrollGameSnapshot) {
  const { gameId, guildId, pendingTimeout } = doc;
  await closeInterruptedMessage(
    client,
    doc,
    "⚠️ This deathroll game was interrupted by a bot restart.",
  );
  if (pendingTimeout) {
    await applyInterruptedTimeout(client, guildId, pendingTimeout);
  }
  await snapshots.markAnnounced(gameId, ["pendingTimeout"]);

  return settleGold(`interrupted deathroll ${gameId}`, async () => {
    if (doc.phase === "don_pending" && doc.pendingResult) {
      await saveGameResult(guildId, snapshotToGameState(doc), {
        endReason: "interrupted",
        ...doc.pendingResult,
      });
    } else {
      await returnStakes(
        guildId,
        snapshotStakes(doc),
        doc.wager || 0,
        "deathroll_refund",
        { gameId, restart: true },
      );
    }
    await deleteGameSnapshot(gameId);
  });
}

/**
 * On boot: sweep leftover DeathrollActiveGames docs from before a restart,
 * then return the wagers no doc accounts for. One bad doc never aborts the
 * loop.
 */
export async function reconcileInterruptedGames(client: Client) {
  await settleGold("the interrupted deathrolls", async () => {
    const docs = await snapshots.fetchInterrupted();
    if (docs.length > 0) {
      console.log(
        `🎲 [deathroll] Reconciling ${docs.length} interrupted game${docs.length !== 1 ? "s" : ""} after restart`,
      );
    }
    const unpaid = new Set<string>();
    for (const doc of docs) {
      const settled = await reconcileGame(client, doc).catch((err: unknown) => {
        console.error(
          `[deathroll] Error reconciling game ${doc.gameId}:`,
          utilities.errorMessage(err),
        );
        return false;
      });
      if (settled) continue;
      for (const { stakeKey } of doc.stakes ?? []) {
        if (stakeKey) unpaid.add(stakeKey);
      }
    }
    await returnAbandonedStakes("deathroll_wager", "deathroll_refund", unpaid);
  });
}
