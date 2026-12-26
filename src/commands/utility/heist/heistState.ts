/** A heist as it stands: its crew, its stages, and how both are shown. */

import { shuffleArray } from "../commandUtils.ts";
import type { Stake } from "../gold/goldEscrow.ts";
import { formatGold } from "../gold/goldMath.ts";
import {
  HEIST_BIG_SCORE_PCT,
  HEIST_COOLDOWN_MS,
  HEIST_MAX_CREW,
  HEIST_MIN_CREW,
  HEIST_SMALL_SCORE_PCT,
  computeHeistLoot,
  rollStageOrder,
} from "./heistMath.ts";
import type { HeistStageKind } from "./heistMath.ts";

// ─── State ────────────────────────────────────────────────────────────

export interface HeistCrewMember extends Stake {
  username: string;
  displayName: string;
}

export type HeistPhase = "lobby" | "active" | "done";

export interface HeistStageResult {
  kind: HeistStageKind;
  pointId: string;
  success: boolean;
  detail: string;
}

export interface HeistState {
  guildId: string;
  channelId: string;
  hostId: string;
  buyin: number;
  phase: HeistPhase;
  crew: HeistCrewMember[];
  /** Members whose stake is being taken: their seat is already theirs. */
  joining: Set<string>;
  stageOrder: HeistStageKind[];
  pointOrder: string[];
  stageResults: HeistStageResult[];
  createdAt: number;
  startedAt: number | null;
  currentMessageId: string | null;
}

export function createHeistState(options: {
  guildId: string;
  channelId: string;
  host: HeistCrewMember;
  buyin: number;
  now: number;
}): HeistState {
  return {
    guildId: options.guildId,
    channelId: options.channelId,
    hostId: options.host.userId,
    buyin: options.buyin,
    phase: "lobby",
    crew: [options.host],
    joining: new Set(),
    stageOrder: [],
    pointOrder: [],
    stageResults: [],
    createdAt: options.now,
    startedAt: null,
    currentMessageId: null,
  };
}

/**
 * Locks the lobby: shuffled stage order and shuffled point rotation, so
 * the crew takes turns fronting the stages. Shuffles injectable.
 */
export function startHeist(
  state: HeistState,
  now: number,
  stageShuffle: () => HeistStageKind[] = rollStageOrder,
  crewShuffle: (arr: string[]) => void = shuffleArray,
) {
  state.stageOrder = stageShuffle();
  const order = state.crew.map((member: HeistCrewMember) => member.userId);
  crewShuffle(order);
  state.pointOrder = order;
  state.phase = "active";
  state.startedAt = now;
}

/** The crew member fronting the given stage (rotates through the crew). */
export function pointForStage(state: HeistState, stageIndex: number) {
  return state.pointOrder[stageIndex % state.pointOrder.length];
}

export function successCount(state: HeistState) {
  return state.stageResults.filter((r: HeistStageResult) => r.success).length;
}

// ─── Rendering ────────────────────────────────────────────────────────

export const STAGE_LABELS: Record<HeistStageKind, string> = {
  sneak: "The Sneak",
  lock: "The Lock",
  riddle: "The Riddle",
};

const STAGE_EMOJI: Record<HeistStageKind, string> = {
  sneak: "🤫",
  lock: "🔓",
  riddle: "🧩",
};

export function formatHeistLobby(
  state: HeistState,
  hoardBalance: number,
  expiresAtUnix: number,
) {
  const bigScore = computeHeistLoot(hoardBalance, HEIST_BIG_SCORE_PCT);
  const smallScore = computeHeistLoot(hoardBalance, HEIST_SMALL_SCORE_PCT);
  let content = `🏦 **HEIST THE HOARD** — the wolf sleeps on **${formatGold(hoardBalance)}**\n`;
  content += `<@${state.hostId}> is assembling a crew! Buy-in: **${formatGold(state.buyin)}** each.\n\n`;
  content += `**Crew (${state.crew.length}/${HEIST_MAX_CREW}):** ${state.crew.map((m: HeistCrewMember) => `<@${m.userId}>`).join(", ")}\n\n`;
  content += `**The plan:** three stages, the crew takes turns on point.\n`;
  content += `🏆 3/3 — steal **${formatGold(bigScore)}** (25% of the hoard), stakes back\n`;
  content += `💰 2/3 — grab **${formatGold(smallScore)}** (10%), stakes back\n`;
  content += `🚨 1/3 — busted: the wolf keeps your stakes\n`;
  content += `🩸 0/3 — mauled: stakes gone and a minute in his jaws\n`;
  content += `-# Lobby closes <t:${expiresAtUnix}:R> · ${HEIST_MIN_CREW}+ crew needed · one heist per server every ${HEIST_COOLDOWN_MS / 3600000}h`;
  return content;
}

export function formatStageProgress(state: HeistState) {
  return state.stageOrder
    .map((kind: HeistStageKind, index: number) => {
      const result = state.stageResults[index];
      const icon = result ? (result.success ? "✅" : "❌") : "⏳";
      return `${icon} ${STAGE_LABELS[kind]}`;
    })
    .join(" · ");
}

export function stageHeader(state: HeistState, stageIndex: number) {
  const kind = state.stageOrder[stageIndex];
  return (
    `🏦 **HEIST — Stage ${stageIndex + 1}/3: ${STAGE_LABELS[kind].toUpperCase()}** ${STAGE_EMOJI[kind]}\n` +
    `${formatStageProgress(state)}\n\n`
  );
}
