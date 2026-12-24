/**
 * Persistence for Deathroll Royale: crash-safe snapshots of in-flight
 * games, the finished-game history collection, and boot reconciliation.
 *
 * Royale games are not resumed after a restart (too much live collector
 * state) — recovery marks the game message as interrupted and refunds
 * every player's wager so no gold is ever eaten by a redeploy. A royale
 * that was already won is paid out instead.
 */

import type { Client } from "discord.js";
import config from "#root/config.ts";
import { getMongoDb } from "../commandUtils.ts";
import {
  payPot,
  returnHold,
  returnStake,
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
  "DeathrollRoyaleActiveGames",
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
export async function returnEntry(
  state: RoyaleState,
  player: RoyalePlayer,
  gameId: string,
  cause: string,
) {
  if (state.wager <= 0) return true;
  const { userId, stakeKey } = player;
  const entry = { userId, stakeKey, amount: state.wager };
  return settleGold(`royale entry ${stakeKey}`, () =>
    returnHold(state.guildId, entry, "royale_refund", { gameId, cause }),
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

/** Pays a won royale and records it, once. */
function payRoyale(stakes: RoyalePlayer[], record: RoyaleRecord) {
  const { gameId, guildId, winnerId, pot, wager, players } = record;
  const winner = {
    userId: winnerId,
    userInfo: players.find(({ userId }) => userId === winnerId),
  };
  return snapshots.settle(gameId, async (session) => {
    const meta = { gameId, wager };
    await payPot(session, guildId, stakes, winner, pot, "royale_pot", meta);
    await getMongoDb()
      .collection(ROYALE_HISTORY_COLLECTION)
      .insertOne({ ...record }, { session });
  });
}

/** Returns every wager of a royale nobody won, once. */
function returnEntries(
  gameId: string,
  { guildId, wager, players }: Pick<
    RoyaleState,
    "guildId" | "wager" | "players"
  >,
  cause: string,
) {
  return snapshots.settle(gameId, async (session) => {
    const meta = { gameId, cause };
    for (const player of players) {
      await returnStake(
        session,
        guildId,
        player,
        wager,
        "royale_refund",
        meta,
      );
    }
  });
}

/**
 * Settles a won royale. Resolves with whether the pot is paid; when not,
 * it is retried, and the result written down first lets a restart in
 * between finish the payment instead of refunding everyone.
 */
export function settleRoyale(
  gameId: string,
  state: RoyaleState,
  winnerId: string,
): Promise<boolean> {
  const result = buildRoyaleRecord(gameId, state, winnerId);
  return settleGold(`royale ${gameId}`, async () => {
    await snapshots.save(gameId, {
      ...buildRoyaleSnapshot(gameId, state),
      // The game is over: there is nothing left on its message to interrupt.
      currentMessageId: null,
      result,
    });
    await payRoyale(state.players, result);
  });
}

/**
 * Returns every wager of a royale nobody won. Resolves with whether the
 * refund went through; when not, it is retried.
 */
export function refundRoyale(
  gameId: string,
  state: RoyaleState,
  cause: string,
): Promise<boolean> {
  return settleGold(`voided royale ${gameId}`, () =>
    returnEntries(gameId, state, cause),
  );
}

// ─── Boot Reconciliation ──────────────────────────────────────────────

async function settleInterrupted(client: Client, doc: RoyaleSnapshot) {
  const { gameId, wager, result } = doc;
  if (result) return payRoyale(doc.players, result);
  await returnEntries(gameId, doc, "restart");
  await closeInterruptedMessage(
    client,
    doc,
    `⚠️ This royale was interrupted by a bot restart.${wager > 0 ? " All wagers have been refunded." : ""}`,
  );
}

/** Settles the royales an earlier process left. Rejects while one is left. */
export function recoverRoyales(client: Client) {
  return snapshots.recover({
    settleOne: (doc) => settleInterrupted(client, doc),
    recordOf: ({ gameId }) =>
      getMongoDb().collection(ROYALE_HISTORY_COLLECTION).findOne({ gameId }),
    stakesOf: ({ players }) => players,
    reason: "royale_wager",
    refundReason: "royale_refund",
  });
}
