/**
 * Shared types and names for the deathroll game modules.
 */

import type { Stake } from "../gold/goldEscrow.ts";
import type { UserInfo } from "../gold/goldRepository.ts";

/** The finished royales, also read when lifetime gold is recomputed. */
export const ROYALE_HISTORY_COLLECTION = "DeathRollRoyaleHistory";

export interface GameRoll {
  userId: string;
  username: string | null | undefined;
  roll: number;
  maxNumber: number;
}

export interface H2HStats {
  player1Wins: number;
  player2Wins: number;
}

export interface GameState {
  initiator: string;
  initiatorName: string | null | undefined;
  opponent: string | null;
  opponentName: string | null | undefined;
  targetUserId: string | null;
  currentNumber: number;
  currentTurn: string | null;
  messageId: string;
  channelId: string;
  startingNumber: number;
  rolls: GameRoll[];
  startedAt: number;
  currentMessageId: string | null;
  timeoutMultiplier: number;
  /** Gold each player staked (0 = timeout-only game). Escrowed up front;
   * paid out (minus rake) to the winner, refunded if there is none. */
  wager: number;
  /** The holds on the players' wallets behind the wager. */
  stakes?: Stake[];
  /** Someone's attempt to accept the challenge, until it is decided:
   * resolves with whether they are in. */
  acceptance?: Promise<boolean> | null;
  /** The challenge's message was taken away: nobody gets in any more. */
  withdrawn?: boolean;
  h2h?: H2HStats | null;
}

export interface PendingTimeoutData {
  loserId: string;
  timeoutDuration: number;
}

/** A determined outcome, saved and paid once no rematch can replace it. */
export interface GameResult {
  /** When the game ended, however much later it is saved. */
  endedAt: number;
  winnerId: string;
  loserId: string;
  winnerInfo: UserInfo;
  loserInfo: UserInfo;
  endReason?: string;
}

export interface UserStats {
  mmrSeason?: string;
  multiplierGames?: number;
  multiplierWins?: number;
  multiplierLosses?: number;
  createdAt?: number;
  userId: string;
  guildId: string;
  mmr: number;
  rd: number;
  currentStreak: number;
  bestStreak: number;
  lastPlayedAt: number;
  wins?: number;
  losses?: number;
  totalGames?: number;
}

export interface PlayerProfile {
  multiplierGames?: number;
  multiplierWins?: number;
  multiplierLosses?: number;
  createdAt?: number;
  wins: number;
  losses: number;
  totalGames: number;
  winRate: number;
  mmr: number;
  rd: number;
  isPlacement: boolean;
  rank: { title: string; emoji: string };
  confidence: number;
  currentStreak: number;
  bestStreak: number;
  lastPlayedAt?: number;
}

export interface AggregatedStats {
  multiplierGames?: number;
  multiplierWins?: number;
  multiplierLosses?: number;
  userId: string;
  wins: number;
  losses: number;
  totalGames: number;
}

/** Lifecycle phase persisted for boot reconciliation. */
export type GamePhase = "pending" | "active" | "don_pending";

/**
 * Compact snapshot of an in-flight game, persisted to the
 * DeathrollActiveGames collection so a restart can reconcile it.
 */
export interface DeathrollGameSnapshot {
  gameId: string;
  guildId: string;
  channelId: string;
  /** Original game message id (used to derive the game-record gameId). */
  messageId: string;
  /** Latest live message id (edited on reconcile), if different. */
  currentMessageId: string | null;
  initiator: string;
  initiatorName: string | null | undefined;
  opponent: string | null;
  opponentName: string | null | undefined;
  currentTurn: string | null;
  currentMax: number;
  startingNumber: number;
  timeoutMultiplier: number;
  wager: number;
  /** Missing on a snapshot written before stakes were held on the wallet. */
  stakes?: Stake[];
  phase: GamePhase;
  rolls: GameRoll[];
  startedAt: number;
  pendingTimeout?: PendingTimeoutData;
  /** Set in the don_pending phase: outcome already determined, save on reconcile. */
  pendingResult?: GameResult;
  updatedAt: number;
}
