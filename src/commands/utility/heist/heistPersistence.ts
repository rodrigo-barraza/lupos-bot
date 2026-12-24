/**
 * Persistence for Heist the Hoard: crash-safe snapshots (a restart
 * refunds every crew member's stake and voids the heist, or finishes the
 * payout of one that was over), the settlement of a finished heist, the
 * heist history, and the per-guild cooldown check.
 */

import type { Client } from "discord.js";
import utilities from "#root/utilities.ts";
import { getMongoDb } from "../commandUtils.ts";
import {
  completeTransfer,
  returnAbandonedStakes,
  returnStakes,
  takeStake,
  useUpStakes,
} from "../gold/goldEscrow.ts";
import {
  closeInterruptedMessage,
  createSnapshotStore,
} from "../gold/gameSnapshots.ts";
import { adjustGold, fetchWallet } from "../gold/goldRepository.ts";
import { settleGold } from "../gold/settlement.ts";
import {
  HEIST_COOLDOWN_MS,
  computeHeistLoot,
  splitHeistLoot,
} from "./heistMath.ts";
import type { HeistOutcome } from "./heistMath.ts";
import type { HeistCrewMember, HeistState } from "./heistGame.ts";

const ACTIVE_HEISTS_COLLECTION = "LuposActiveHeists";
const HEIST_HISTORY_COLLECTION = "LuposHeistHistory";

let heistIndexesEnsured = false;

function getActiveHeistsCollection() {
  const collection = getMongoDb().collection(ACTIVE_HEISTS_COLLECTION);
  if (!heistIndexesEnsured) {
    heistIndexesEnsured = true;
    Promise.all([
      collection.createIndex({ heistId: 1 }, { unique: true }),
      getMongoDb()
        .collection(HEIST_HISTORY_COLLECTION)
        .createIndex({ guildId: 1, endedAt: -1 }),
    ]).catch((err: unknown) =>
      console.error(
        "Failed to ensure heist indexes:",
        utilities.errorMessage(err),
      ),
    );
  }
  return collection;
}

// ─── Snapshots ────────────────────────────────────────────────────────

interface HeistSnapshot {
  heistId: string;
  guildId: string;
  channelId: string;
  currentMessageId: string | null;
  hostId: string;
  buyin: number;
  phase: string;
  crew: HeistCrewMember[];
  /** Set once the heist is over: what is left to pay, also after a restart. */
  settlement?: HeistSettlement;
  updatedAt: number;
}

const snapshots = createSnapshotStore<HeistSnapshot>(
  "heist",
  "heistId",
  getActiveHeistsCollection,
);

function buildHeistSnapshot(heistId: string, state: HeistState): HeistSnapshot {
  return {
    heistId,
    guildId: state.guildId,
    channelId: state.channelId,
    currentMessageId: state.currentMessageId,
    hostId: state.hostId,
    buyin: state.buyin,
    phase: state.phase,
    crew: [...state.crew],
    updatedAt: Date.now(),
  };
}

/** Upserts the snapshot of a heist. Never rejects; need not be awaited. */
export function persistHeistSnapshot(heistId: string, state: HeistState) {
  return snapshots.save(heistId, buildHeistSnapshot(heistId, state));
}

// ─── Stakes ───────────────────────────────────────────────────────────

/** Takes one crew member's stake. */
export function takeCrewStake(
  state: HeistState,
  member: HeistCrewMember & { stakeKey: string },
  heistId: string,
) {
  const { userId, stakeKey, username, displayName } = member;
  return takeStake(
    state.guildId,
    { userId, stakeKey, amount: state.buyin },
    "heist_stake",
    "heist_refund",
    { userInfo: { username, displayName }, meta: { heistId } },
  );
}

/** Gives one stake back. Resolves with whether it went through. */
export function returnCrewStake(
  state: HeistState,
  member: HeistCrewMember,
  heistId: string,
  cause: string,
) {
  return settleGold(`heist stake ${member.stakeKey ?? member.userId}`, () =>
    returnStakes(state.guildId, [member], state.buyin, "heist_refund", {
      gameId: heistId,
      cause,
    }),
  );
}

// ─── Settlement ───────────────────────────────────────────────────────

/** Everything a finished heist still has to move, decided once. */
interface HeistSettlement {
  wolfId: string;
  stakesReturned: boolean;
  /** The history entry; its `loot` is what the hoard could give. */
  record: {
    heistId: string;
    guildId: string;
    channelId: string;
    hostId: string;
    buyin: number;
    crew: HeistCrewMember[];
    tier: HeistOutcome["tier"];
    loot: number;
    successes: number;
    stageResults: { kind: string; pointId: string; success: boolean }[];
    startedAt: number;
    endedAt: number;
  };
}

/** What the finale tells the crew once the gold has moved. */
export interface HeistPayout {
  /** The gold taken from the hoard; 0 when there was none after all. */
  loot: number;
  shares: number[];
  hoardBalance: number;
}

/** Decides the loot by what the hoard holds now. */
async function planSettlement(
  heistId: string,
  state: HeistState,
  outcome: HeistOutcome,
  wolfId: string,
): Promise<HeistSettlement> {
  const wolfWallet =
    outcome.hoardPct > 0 ? await fetchWallet(state.guildId, wolfId) : null;
  return {
    wolfId,
    stakesReturned: outcome.stakesReturned,
    record: {
      heistId,
      guildId: state.guildId,
      channelId: state.channelId,
      hostId: state.hostId,
      buyin: state.buyin,
      crew: state.crew,
      tier: outcome.tier,
      loot: computeHeistLoot(wolfWallet?.balance ?? 0, outcome.hoardPct),
      successes: state.stageResults.filter((stage) => stage.success).length,
      stageResults: state.stageResults.map(({ kind, pointId, success }) => ({
        kind,
        pointId,
        success,
      })),
      startedAt: state.createdAt,
      endedAt: Date.now(),
    },
  };
}

/** Moves the loot from the hoard to the crew, all of it or nothing. */
async function payLoot({
  wolfId,
  record,
}: HeistSettlement): Promise<HeistPayout> {
  const { heistId, guildId, loot, crew, tier } = record;
  const shares = splitHeistLoot(loot, crew.length);
  const hoardBalance =
    loot > 0
      ? await completeTransfer(
          guildId,
          wolfId,
          "heist_loot",
          `${heistId}:loot`,
          crew.map(({ userId, username, displayName }, index) => ({
            userId,
            amount: shares[index],
            reason: "heist_loot",
            userInfo: { username, displayName },
            meta: { heistId },
          })),
          { heistId, tier },
        )
      : null;
  return hoardBalance === null
    ? { loot: 0, shares: [], hoardBalance: 0 }
    : { loot, shares, hoardBalance };
}

/** Forfeited stakes flow into the hoard — closed loop. */
async function forfeitStakes({ wolfId, record }: HeistSettlement) {
  const { heistId, guildId, crew, buyin } = record;
  await useUpStakes(guildId, crew, "heist_stake");
  const hoard = await adjustGold(
    guildId,
    wolfId,
    buyin * crew.length,
    "heist_stake",
    {
      userInfo: { username: "Lupos", displayName: "Lupos" },
      meta: { heistId, forfeited: true },
      key: `${heistId}:forfeit`,
    },
  );
  if (!hoard.ok) throw new Error("forfeited stakes not credited");
  return { loot: 0, shares: [], hoardBalance: hoard.balance };
}

/**
 * Moves everything a finished heist owes, then records it (the history is
 * also the data source for the guild cooldown). Every step is safe to
 * repeat, and the snapshot goes last. Throws when Mongo did not take all.
 */
async function executeSettlement(
  settlement: HeistSettlement,
): Promise<HeistPayout> {
  const { record } = settlement;
  const { heistId, guildId, crew, buyin } = record;
  let payout: HeistPayout;
  if (settlement.stakesReturned) {
    payout = await payLoot(settlement);
    await returnStakes(guildId, crew, buyin, "heist_refund", {
      gameId: heistId,
    });
  } else {
    payout = await forfeitStakes(settlement);
  }
  await getMongoDb()
    .collection(HEIST_HISTORY_COLLECTION)
    .updateOne(
      { heistId },
      { $set: { ...record, loot: payout.loot } },
      { upsert: true },
    );
  await snapshots.remove(heistId);
  return payout;
}

/**
 * Settles a finished heist. What it owes is decided and written down before
 * any gold moves, so a restart in between finishes the payout instead of
 * refunding the crew. Resolves with what was paid, or with null when Mongo
 * did not take it yet and it is being retried.
 */
export async function settleHeist(
  heistId: string,
  state: HeistState,
  outcome: HeistOutcome,
  wolfId: string,
): Promise<HeistPayout | null> {
  let settlement: HeistSettlement | null = null;
  let payout: HeistPayout | null = null;
  await settleGold(`heist ${heistId}`, async () => {
    settlement ??= await planSettlement(heistId, state, outcome, wolfId);
    const written = await snapshots.save(heistId, {
      ...buildHeistSnapshot(heistId, state),
      // The heist is over: there is nothing left on its message to interrupt.
      currentMessageId: null,
      settlement,
    });
    if (!written) throw new Error("settlement not written down");
    payout = await executeSettlement(settlement);
  });
  return payout;
}

/**
 * Returns every stake of a heist that did not take place. Resolves with
 * whether the refund went through; when not, it is retried.
 */
export function refundHeist(
  heistId: string,
  { guildId, crew, buyin }: Pick<HeistState, "guildId" | "crew" | "buyin">,
  cause: string,
): Promise<boolean> {
  return settleGold(`voided heist ${heistId}`, async () => {
    await returnStakes(guildId, crew, buyin, "heist_refund", {
      gameId: heistId,
      cause,
    });
    await snapshots.remove(heistId);
  });
}

// ─── Cooldown ─────────────────────────────────────────────────────────

/**
 * Milliseconds until this guild may heist again (0 = ready now).
 * The cooldown runs from the END of the last completed heist.
 */
export async function getHeistCooldownRemaining(
  guildId: string,
): Promise<number> {
  try {
    const last = await getMongoDb()
      .collection(HEIST_HISTORY_COLLECTION)
      .find({ guildId })
      .sort({ endedAt: -1 })
      .limit(1)
      .toArray();
    if (last.length === 0) return 0;
    const elapsed = Date.now() - (last[0].endedAt as number);
    return Math.max(0, HEIST_COOLDOWN_MS - elapsed);
  } catch (err: unknown) {
    console.error(
      "[heist] Cooldown check failed:",
      utilities.errorMessage(err),
    );
    return 0;
  }
}

// ─── Boot Reconciliation ──────────────────────────────────────────────

/** Resolves with whether the heist's gold is settled. */
async function reconcileHeist(client: Client, doc: HeistSnapshot) {
  const { heistId, settlement } = doc;
  if (settlement) {
    return settleGold(`heist ${heistId}`, async () => {
      await executeSettlement(settlement);
    });
  }
  const refunded = await refundHeist(heistId, doc, "restart");
  await closeInterruptedMessage(
    client,
    doc,
    `⚠️ The heist was interrupted by a bot restart — all stakes ${refunded ? "refunded" : "are on their way back"}. The wolf stirs, none the wiser.`,
  );
  if (!refunded) await snapshots.markAnnounced(heistId);
  return refunded;
}

/**
 * On boot: refund every crew member of an interrupted heist (a restart
 * voids it — nobody loses gold to a redeploy), finish paying one that was
 * over, then return the stakes no snapshot accounts for. One bad doc never
 * aborts the loop.
 */
export async function reconcileInterruptedHeists(client: Client) {
  await settleGold("the interrupted heists", async () => {
    const docs = await snapshots.fetchInterrupted();
    if (docs.length > 0) {
      console.log(
        `🏦 [heist] Reconciling ${docs.length} interrupted heist${docs.length !== 1 ? "s" : ""} after restart`,
      );
    }
    const unpaid = new Set<string>();
    for (const doc of docs) {
      const settled = await reconcileHeist(client, doc).catch(
        (err: unknown) => {
          console.error(
            `[heist] Error reconciling ${doc.heistId}:`,
            utilities.errorMessage(err),
          );
          return false;
        },
      );
      if (settled) continue;
      for (const { stakeKey } of doc.crew) {
        if (stakeKey) unpaid.add(stakeKey);
      }
    }
    await returnAbandonedStakes("heist_stake", "heist_refund", unpaid);
  });
}
