/** What a royale looks like in the channel: its texts and its buttons. */

import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
import { HOUSE_RAKE, computeRoyalePot, formatGold } from "../gold/goldMath.ts";
import { BASE_TIMEOUT_MINUTES } from "./mmr.ts";
import { MIN_ROYALE_PLAYERS, aliveInOrder } from "./royaleState.ts";
import type {
  RoyaleElimination,
  RoyalePlayer,
  RoyaleState,
} from "./royaleState.ts";

/** Max rolls shown in the live message (content must stay under 2000). */
const ROLL_HISTORY_TAIL = 10;

export function playerMention(userId: string) {
  return `<@${userId}>`;
}

export function formatRoyaleLobby(state: RoyaleState, expiresAtUnix: number) {
  const pot = computeRoyalePot(state.wager, state.players.length);
  let content = `⚔️ **DEATHROLL ROYALE** — starting number **${state.startingNumber}**`;
  if (state.wager > 0) content += ` · entry ${formatGold(state.wager)}`;
  content += `\n`;
  content += `${playerMention(state.hostId)} is hosting a battle royale!\n\n`;
  content += `**Players (${state.players.length}/${state.maxPlayers}):** ${state.players.map((p: RoyalePlayer) => playerMention(p.userId)).join(", ")}\n`;
  content += `**Current pot:** ${formatGold(pot)}${state.wager > 0 ? ` (wagers, after ${Math.round(HOUSE_RAKE * 100)}% house rake)` : ` (house bonus)`}\n\n`;
  content += `Roll in turns — hit **0** and you're eliminated (1min timeout). `;
  content += `Last one standing takes the pot; the final loser gets timed out for ${BASE_TIMEOUT_MINUTES} minutes!\n`;
  content += `-# Lobby closes <t:${expiresAtUnix}:R> · at least ${MIN_ROYALE_PLAYERS} players needed · ${state.maxPlayers} auto-starts`;
  return content;
}

export function formatRoyaleGame(
  state: RoyaleState,
  banner: string | null = null,
) {
  const alive = aliveInOrder(state);
  let content = `⚔️ **DEATHROLL ROYALE** — Round ${state.round}`;
  if (state.wager > 0)
    content += ` · pot ${formatGold(computeRoyalePot(state.wager, state.players.length))}`;
  content += `\n`;
  content += `**Alive (${alive.length}):** ${alive.map(playerMention).join(" → ")}\n`;
  if (state.eliminated.length > 0) {
    content += `💀 **Out:** ${state.eliminated.map((e: RoyaleElimination) => playerMention(e.userId)).join(", ")}\n`;
  }

  if (banner) content += `\n${banner}\n`;

  const tail = state.rolls.slice(-ROLL_HISTORY_TAIL);
  const skipped = state.rolls.length - tail.length;
  content += `\n**Roll History:**\n`;
  if (skipped > 0)
    content += `-# …${skipped} earlier roll${skipped !== 1 ? "s" : ""}\n`;
  for (let i = 0; i < tail.length; i++) {
    const roll = tail[i];
    const clutch = roll.roll === 1 ? " ⚡ **CLUTCH!**" : "";
    const death = roll.roll === 0 ? " 💀" : "";
    content += `-# ${skipped + i + 1}. ${playerMention(roll.userId)} rolled **${roll.roll}** (from 0-${roll.maxNumber})${clutch}${death}\n`;
  }

  content += `\nCurrent number: **${state.currentNumber}**\n`;
  content += `${playerMention(state.currentTurn as string)}, it's your turn!`;
  return content;
}

export function buildRoyaleLobbyRow(gameId: string, wager: number) {
  const joinButton = new ButtonBuilder()
    .setCustomId(`droyale_join_${gameId}`)
    .setLabel(wager > 0 ? `Join (${wager}g entry)` : "Join")
    .setStyle(ButtonStyle.Danger)
    .setEmoji("⚔️");
  const leaveButton = new ButtonBuilder()
    .setCustomId(`droyale_leave_${gameId}`)
    .setLabel("Leave")
    .setStyle(ButtonStyle.Secondary);
  const startButton = new ButtonBuilder()
    .setCustomId(`droyale_start_${gameId}`)
    .setLabel("Start")
    .setStyle(ButtonStyle.Success)
    .setEmoji("🎲");
  const cancelButton = new ButtonBuilder()
    .setCustomId(`droyale_cancel_${gameId}`)
    .setLabel("Cancel")
    .setStyle(ButtonStyle.Secondary)
    .setEmoji("❌");

  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      joinButton,
      leaveButton,
      startButton,
      cancelButton,
    ),
  ];
}

export function buildRoyaleRollRow(gameId: string, maxNumber: number) {
  const rollButton = new ButtonBuilder()
    .setCustomId(`droyale_roll_${gameId}`)
    .setLabel(`Roll (0-${maxNumber})`)
    .setStyle(ButtonStyle.Primary)
    .setEmoji("🎲");
  return [new ActionRowBuilder<ButtonBuilder>().addComponents(rollButton)];
}
