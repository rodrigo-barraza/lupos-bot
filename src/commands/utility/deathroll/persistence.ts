/**
 * Crash-safe persistence for in-flight deathroll games.
 *
 * Every state change upserts a compact snapshot to the
 * `DeathrollActiveGames` collection; the doc is deleted by the transaction
 * that settles the game, paid out or refunded. After a restart
 * `recoverDeathrolls` settles what was left: it saves the result when the
 * outcome was already determined (DoN-pending phase) and returns the
 * wagers when it was not.
 */

import type { Client } from "discord.js";
import { tryTimeoutMember } from "../commandUtils.ts";
import { returnStake } from "../gold/goldEscrow.ts";
import type { Stake } from "../gold/goldEscrow.ts";
import {
  closeInterruptedMessage,
  createSnapshotStore,
} from "../gold/gameSnapshots.ts";
import { recordGameResult, recordIdOf } from "./gameResult.ts";
import { getDeathrollCollections } from "./repository.ts";
import type {
  DeathrollGameSnapshot,
  GamePhase,
  GameResult,
  GameState,
  PendingTimeoutData,
} from "./types.ts";

const snapshots = createSnapshotStore<DeathrollGameSnapshot>(
  "deathroll",
  "gameId",
  "DeathrollActiveGames",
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

/** Upserts the snapshot for a game. Never rejects; need not be awaited. */
export function persistGameSnapshot(
  gameId: string,
  guildId: string,
  game: GameState,
  phase: GamePhase,
  extras: OutcomeExtras = {},
): Promise<void> {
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

// ─── Settlement ───────────────────────────────────────────────────────

/** Saves a won game and pays it, once. Rejects when Mongo did not take it. */
export function payGame(
  gameId: string,
  guildId: string,
  game: GameState,
  result: GameResult,
) {
  return snapshots.settle(gameId, (session) =>
    recordGameResult(session, guildId, game, result),
  );
}

/** Returns the wagers of a game nobody won, once. Rejects like payGame. */
export function refundGame(
  gameId: string,
  guildId: string,
  { stakes = [], wager }: Pick<GameState, "stakes" | "wager">,
  cause: string,
) {
  return snapshots.settle(gameId, async (session) => {
    const meta = { gameId, cause };
    for (const stake of stakes) {
      await returnStake(
        session,
        guildId,
        stake,
        wager,
        "deathroll_refund",
        meta,
      );
    }
  });
}

// ─── Boot Reconciliation ──────────────────────────────────────────────

/**
 * Rebuilds a GameState from a snapshot so payGame can record it.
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

async function settleInterrupted(client: Client, doc: DeathrollGameSnapshot) {
  const { gameId, guildId, pendingTimeout } = doc;
  const game = snapshotToGameState(doc);
  if (doc.phase === "don_pending" && doc.pendingResult) {
    const result = {
      endReason: "interrupted",
      ...doc.pendingResult,
      // A snapshot without it was written at the end of its game.
      endedAt: doc.pendingResult.endedAt ?? doc.updatedAt,
    };
    await payGame(gameId, guildId, game, result);
  } else {
    await refundGame(gameId, guildId, game, "restart");
  }
  await closeInterruptedMessage(
    client,
    doc,
    "⚠️ This deathroll game was interrupted by a bot restart.",
  );
  if (pendingTimeout) {
    await applyInterruptedTimeout(client, guildId, pendingTimeout);
  }
}

/** Settles the games an earlier process left. Rejects while one is left. */
export function recoverDeathrolls(client: Client) {
  return snapshots.recover({
    settleOne: (doc) => settleInterrupted(client, doc),
    recordOf: ({ guildId, messageId }) =>
      getDeathrollCollections().gamesCollection.findOne({
        gameId: recordIdOf(guildId, messageId),
      }),
    stakesOf: snapshotStakes,
    reason: "deathroll_wager",
    refundReason: "deathroll_refund",
  });
}
