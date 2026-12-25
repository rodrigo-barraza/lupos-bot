/**
 * Persistence for Heist the Hoard: crash-safe snapshots (a restart
 * refunds every crew member's stake and voids the heist, or settles one
 * that was over), the settlement of a finished heist, the heist history,
 * and the per-guild cooldown check.
 */

import type { Client } from "discord.js";
import type { ClientSession } from "mongodb";
import { getMongoDb } from "../commandUtils.ts";
import {
  returnHold,
  returnStake,
  spendStake,
  takeStake,
  transferGold,
} from "../gold/goldEscrow.ts";
import {
  closeInterruptedMessage,
  createSnapshotStore,
} from "../gold/gameSnapshots.ts";
import { creditGold, fetchWallet } from "../gold/goldRepository.ts";
import { settleGold } from "../gold/settlement.ts";
import {
  HEIST_COOLDOWN_MS,
  computeHeistLoot,
  splitHeistLoot,
} from "./heistMath.ts";
import type { HeistOutcome } from "./heistMath.ts";
import type { HeistCrewMember, HeistState } from "./heistState.ts";

const ACTIVE_HEISTS_COLLECTION = "LuposActiveHeists";
const HEIST_HISTORY_COLLECTION = "LuposHeistHistory";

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
  /** Set once the heist is over: it is settled by this, not refunded. */
  ending?: HeistEnding;
  updatedAt: number;
}

const snapshots = createSnapshotStore<HeistSnapshot>(
  "heist",
  "heistId",
  ACTIVE_HEISTS_COLLECTION,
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
  { userId, stakeKey }: HeistCrewMember,
  heistId: string,
  cause: string,
) {
  const stake = { userId, stakeKey, amount: state.buyin };
  const meta = { gameId: heistId, cause };
  return settleGold(`heist stake ${stakeKey}`, () =>
    returnHold(state.guildId, stake, "heist_refund", meta),
  );
}

/** Returns the whole crew's stakes within a settlement. */
async function returnCrewStakes(
  session: ClientSession,
  { guildId, crew, buyin }: Pick<HeistState, "guildId" | "crew" | "buyin">,
  meta: Record<string, unknown>,
) {
  for (const member of crew) {
    await returnStake(session, guildId, member, buyin, "heist_refund", meta);
  }
}

// ─── Settlement ───────────────────────────────────────────────────────

/** How a heist ended, which is all its settlement needs to know. */
interface HeistEnding {
  wolfId: string;
  stakesReturned: boolean;
  hoardPct: number;
  /** The history entry but for its loot. */
  record: {
    heistId: string;
    guildId: string;
    channelId: string;
    hostId: string;
    buyin: number;
    crew: HeistCrewMember[];
    tier: HeistOutcome["tier"];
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

function describeEnding(
  heistId: string,
  state: HeistState,
  outcome: HeistOutcome,
  wolfId: string,
): HeistEnding {
  return {
    wolfId,
    stakesReturned: outcome.stakesReturned,
    hoardPct: outcome.hoardPct,
    record: {
      heistId,
      guildId: state.guildId,
      channelId: state.channelId,
      hostId: state.hostId,
      buyin: state.buyin,
      crew: state.crew,
      tier: outcome.tier,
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

/** Moves the loot, by what the hoard holds now, from the wolf to the crew. */
async function payLoot(
  session: ClientSession,
  { wolfId, hoardPct, record }: HeistEnding,
): Promise<HeistPayout> {
  const { heistId, guildId, crew, tier } = record;
  const hoard = await fetchWallet(guildId, wolfId, session);
  const hoardBalance = hoard?.balance ?? 0;
  const loot = computeHeistLoot(hoardBalance, hoardPct);
  if (loot <= 0) return { loot: 0, shares: [], hoardBalance };

  const shares = splitHeistLoot(loot, crew.length);
  const { balance } = await transferGold(
    session,
    guildId,
    { userId: wolfId },
    "heist_loot",
    crew.map(({ userId, username, displayName }, index) => ({
      userId,
      amount: shares[index],
      reason: "heist_loot",
      userInfo: { username, displayName },
      meta: { heistId },
    })),
    { heistId, tier },
  );
  return { loot, shares, hoardBalance: balance };
}

/** Forfeited stakes flow into the hoard — closed loop. */
async function forfeitStakes(
  session: ClientSession,
  { wolfId, record }: HeistEnding,
): Promise<HeistPayout> {
  const { heistId, guildId, crew, buyin } = record;
  for (const member of crew) await spendStake(session, guildId, member);
  const hoardBalance = await creditGold(session, guildId, {
    userId: wolfId,
    amount: buyin * crew.length,
    reason: "heist_stake",
    userInfo: { username: "Lupos", displayName: "Lupos" },
    meta: { heistId, forfeited: true },
  });
  return { loot: 0, shares: [], hoardBalance };
}

/**
 * Moves everything a finished heist owes and records it, once. The history
 * entry is what the guild's cooldown runs from.
 */
function payHeist(ending: HeistEnding): Promise<HeistPayout> {
  const { record, stakesReturned } = ending;
  const { heistId } = record;
  return snapshots.settle(heistId, async (session) => {
    const payout = await (stakesReturned ? payLoot : forfeitStakes)(
      session,
      ending,
    );
    if (stakesReturned) {
      await returnCrewStakes(session, record, { gameId: heistId });
    }
    await getMongoDb()
      .collection(HEIST_HISTORY_COLLECTION)
      .insertOne({ ...record, loot: payout.loot }, { session });
    return payout;
  });
}

/**
 * Settles a finished heist, then calls `onSettled`. Resolves with what was
 * paid, or with null when Mongo did not take it yet: then it is retried,
 * and the ending written down first lets a restart in between settle it
 * instead of refunding the crew.
 */
export async function settleHeist(
  heistId: string,
  state: HeistState,
  outcome: HeistOutcome,
  wolfId: string,
  onSettled: () => void,
): Promise<HeistPayout | null> {
  const ending = describeEnding(heistId, state, outcome, wolfId);
  let payout: HeistPayout | null = null;
  await settleGold(`heist ${heistId}`, async () => {
    await snapshots.save(heistId, {
      ...buildHeistSnapshot(heistId, state),
      // The heist is over: there is nothing left on its message to interrupt.
      currentMessageId: null,
      ending,
    });
    payout = await payHeist(ending);
    onSettled();
  });
  return payout;
}

/** Returns every stake of a heist that did not take place, once. */
function voidStakes(
  heistId: string,
  heist: Pick<HeistState, "guildId" | "crew" | "buyin">,
  cause: string,
) {
  return snapshots.settle(heistId, (session) =>
    returnCrewStakes(session, heist, { gameId: heistId, cause }),
  );
}

/**
 * Returns every stake of a heist that did not take place. Resolves with
 * whether the refund went through; when not, it is retried.
 */
export function refundHeist(
  heistId: string,
  state: HeistState,
  cause: string,
): Promise<boolean> {
  return settleGold(`voided heist ${heistId}`, () =>
    voidStakes(heistId, state, cause),
  );
}

// ─── Cooldown ─────────────────────────────────────────────────────────

/**
 * Milliseconds until this guild may heist again (0 = ready now). The
 * cooldown runs from the END of the last heist, also of one that was over
 * when the bot restarted and is still to be settled. Rejects when that
 * cannot be read.
 */
export async function getHeistCooldownRemaining(
  guildId: string,
): Promise<number> {
  const db = getMongoDb();
  // In this order: settling a heist takes its ending away and writes its
  // history in one go, so an ending already gone is in the history by now.
  const unsettled = await db
    .collection<HeistSnapshot>(ACTIVE_HEISTS_COLLECTION)
    .find({ guildId, ending: { $exists: true } })
    .toArray();
  const [last] = await db
    .collection(HEIST_HISTORY_COLLECTION)
    .find({ guildId })
    .sort({ endedAt: -1 })
    .limit(1)
    .toArray();
  const endedAt = Math.max(
    last?.endedAt ?? 0,
    ...unsettled.map(({ ending }) => ending?.record.endedAt ?? 0),
  );
  return Math.max(0, HEIST_COOLDOWN_MS - (Date.now() - endedAt));
}

// ─── Boot Reconciliation ──────────────────────────────────────────────

async function settleInterrupted(client: Client, doc: HeistSnapshot) {
  if (doc.ending) return payHeist(doc.ending);
  await voidStakes(doc.heistId, doc, "restart");
  await closeInterruptedMessage(
    client,
    doc,
    "⚠️ The heist was interrupted by a bot restart — all stakes refunded. The wolf stirs, none the wiser.",
  );
}

/**
 * Settles the heists an earlier process left: a restart voids a heist
 * (nobody loses gold to a redeploy) unless it was over. Rejects while one
 * is left.
 */
// one-source: allow — both call the one `recover`; this names the heists' own records
export function recoverHeists(client: Client) {
  return snapshots.recover({
    settleOne: (doc) => settleInterrupted(client, doc),
    recordOf: ({ heistId }) =>
      getMongoDb().collection(HEIST_HISTORY_COLLECTION).findOne({ heistId }),
    stakesOf: ({ crew }) => crew,
    reason: "heist_stake",
    refundReason: "heist_refund",
  });
}
