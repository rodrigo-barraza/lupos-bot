/** The rules of a royale as a pure state machine, with no I/O. */

import { shuffleArray } from "../commandUtils.ts";
import type { Stake } from "../gold/goldEscrow.ts";
import type { GameRoll } from "./types.ts";

export const MIN_ROYALE_PLAYERS = 2;
export const MAX_ROYALE_PLAYERS = 10;
export const DEFAULT_ROYALE_PLAYERS = 8;

// ─── State ────────────────────────────────────────────────────────────

export interface RoyalePlayer extends Stake {
  username: string;
  displayName: string;
}

export interface RoyaleElimination {
  userId: string;
  forfeit: boolean;
}

export type RoyalePhase = "lobby" | "active" | "done";

export interface RoyaleState {
  guildId: string;
  channelId: string;
  hostId: string;
  startingNumber: number;
  wager: number;
  maxPlayers: number;
  phase: RoyalePhase;
  players: RoyalePlayer[];
  /** Members whose wager is being taken: their seat is already theirs. */
  joining: Set<string>;
  turnOrder: string[];
  eliminated: RoyaleElimination[];
  currentTurn: string | null;
  currentNumber: number;
  rolls: GameRoll[];
  round: number;
  createdAt: number;
  startedAt: number | null;
  currentMessageId: string | null;
}

export type RoyaleRollEvent =
  | { type: "advance"; nextPlayerId: string }
  | {
      type: "eliminated";
      userId: string;
      forfeit: boolean;
      nextPlayerId: string;
    }
  | {
      type: "winner";
      winnerId: string;
      finalLoserId: string;
      finalForfeit: boolean;
    };

// ─── Pure State Machine ───────────────────────────────────────────────

export function createRoyaleState(options: {
  guildId: string;
  channelId: string;
  host: RoyalePlayer;
  startingNumber: number;
  wager: number;
  maxPlayers: number;
  now: number;
}): RoyaleState {
  return {
    guildId: options.guildId,
    channelId: options.channelId,
    hostId: options.host.userId,
    startingNumber: options.startingNumber,
    wager: options.wager,
    maxPlayers: options.maxPlayers,
    phase: "lobby",
    players: [options.host],
    joining: new Set(),
    turnOrder: [],
    eliminated: [],
    currentTurn: null,
    currentNumber: options.startingNumber,
    rolls: [],
    round: 1,
    createdAt: options.now,
    startedAt: null,
    currentMessageId: null,
  };
}

export function isEliminated(state: RoyaleState, userId: string) {
  return state.eliminated.some((e: RoyaleElimination) => e.userId === userId);
}

/** Alive players in turn order. */
export function aliveInOrder(state: RoyaleState) {
  return state.turnOrder.filter(
    (userId: string) => !isEliminated(state, userId),
  );
}

/**
 * The next alive player after `userId` in cyclic turn order. `userId`
 * itself may already be eliminated (it's still in turnOrder).
 */
export function nextAliveAfter(state: RoyaleState, userId: string) {
  const order = state.turnOrder;
  const start = order.indexOf(userId);
  for (let step = 1; step <= order.length; step++) {
    const candidate = order[(start + step) % order.length];
    if (!isEliminated(state, candidate)) return candidate;
  }
  return null;
}

/**
 * Locks the lobby and begins the game: shuffled turn order, first turn.
 * `shuffle` is injectable for deterministic tests.
 */
export function startRoyale(
  state: RoyaleState,
  now: number,
  shuffle: (array: string[]) => void = shuffleArray,
) {
  const order = state.players.map((p: RoyalePlayer) => p.userId);
  shuffle(order);
  state.turnOrder = order;
  state.phase = "active";
  state.currentNumber = state.startingNumber;
  state.currentTurn = order[0];
  state.startedAt = now;
}

/**
 * Applies the current player's roll: 0 eliminates them (and resets the
 * number for the survivors), anything else becomes the next max.
 */
export function applyRoyaleRoll(
  state: RoyaleState,
  roll: number,
): RoyaleRollEvent {
  const roller = state.currentTurn as string;
  state.rolls.push({
    userId: roller,
    username: state.players.find((p: RoyalePlayer) => p.userId === roller)
      ?.username,
    roll,
    maxNumber: state.currentNumber,
  });

  if (roll === 0) {
    return eliminateRoyalePlayer(state, roller, false);
  }

  state.currentNumber = roll;
  const next = nextAliveAfter(state, roller) as string;
  state.currentTurn = next;
  return { type: "advance", nextPlayerId: next };
}

/**
 * Eliminates a player (rolled 0, or forfeited on turn timeout). With one
 * survivor left the game is over; otherwise the number resets and play
 * continues with the next alive player.
 */
export function eliminateRoyalePlayer(
  state: RoyaleState,
  userId: string,
  forfeit: boolean,
): RoyaleRollEvent {
  state.eliminated.push({ userId, forfeit });

  const alive = aliveInOrder(state);
  if (alive.length <= 1) {
    state.phase = "done";
    state.currentTurn = null;
    return {
      type: "winner",
      winnerId: alive[0],
      finalLoserId: userId,
      finalForfeit: forfeit,
    };
  }

  state.round++;
  state.currentNumber = state.startingNumber;
  state.currentTurn = nextAliveAfter(state, userId);
  return {
    type: "eliminated",
    userId,
    forfeit,
    nextPlayerId: state.currentTurn as string,
  };
}
