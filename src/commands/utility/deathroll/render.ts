/**
 * Presentation layer for deathroll: game message formatting and
 * button-row builders.
 */

import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
import { BASE_TIMEOUT_MINUTES, UNRANKED_DISPLAY, formatStreak } from "./mmr.ts";
import { computeWagerPot, formatGold } from "../gold/goldMath.ts";
import type { GameState, PlayerProfile } from "./types.ts";

export interface EndGameDisplayStats {
  initiator?: PlayerProfile;
  opponent?: PlayerProfile;
  winnerRank?: string;
  loserRank?: string;
  winnerMmrChange?: string;
  loserMmrChange?: string;
  winnerStreak?: number;
  loserStreak?: number;
  winnerGold?: number;
  winnerPot?: number;
}

/** "50g each, winner takes 90g", or null for a game without gold. */
function describeWager({ wager }: GameState) {
  if (wager <= 0) return null;
  return `${formatGold(wager)} each, winner takes ${formatGold(computeWagerPot(wager, 2))}`;
}

/** The rolls so far, a line per player, in the order they roll in. */
function describeRolls(game: GameState) {
  const [first] = game.rolls;
  if (!first) return "";
  const rollers = [...new Set(game.rolls.map(({ userId }) => userId))];
  const lines = rollers.map((userId) => {
    const rolls = game.rolls
      .filter((roll) => roll.userId === userId)
      .map(({ roll }) => (roll === 1 ? "1 ⚡" : String(roll)));
    return `-# <@${userId}> ${rolls.join(" → ")}`;
  });
  return [
    `-# From ${game.startingNumber}. 🪙 The coin had <@${first.userId}> roll first.`,
    ...lines,
  ].join("\n");
}

function describePlayer(userId: string, profile: PlayerProfile | undefined) {
  if (!profile) return `<@${userId}>`;
  return profile.isPlacement
    ? `${UNRANKED_DISPLAY.emoji} <@${userId}> unranked`
    : `${profile.rank.emoji} <@${userId}> ${profile.mmr}`;
}

/** What the players bring along: their ratings and their earlier games. */
function describePlayers(game: GameState, stats: EndGameDisplayStats | null) {
  const parts = stats
    ? [
        describePlayer(game.initiator, stats.initiator),
        describePlayer(game.opponent as string, stats.opponent),
      ]
    : [];
  const { player1Wins = 0, player2Wins = 0 } = game.h2h ?? {};
  if (player1Wins + player2Wins > 0) {
    parts.push(`past games ${player1Wins}–${player2Wins}`);
  }
  return parts.length > 0 ? `-# ${parts.join(" · ")}` : "";
}

/** The number, whose turn it is, and below them, small, how it got there. */
export function formatTurnMessage(
  game: GameState,
  stats: EndGameDisplayStats | null,
) {
  const headline = [
    `🎲 <@${game.initiator}> vs <@${game.opponent as string}>`,
    describeWager(game),
    game.timeoutMultiplier > 1
      ? `🎰 ${game.timeoutMultiplier * BASE_TIMEOUT_MINUTES} min timeout`
      : null,
  ];
  return [
    headline.filter(Boolean).join(" · "),
    `# ${game.currentNumber}`,
    `<@${game.currentTurn as string}>, it's your turn! Roll a 0 and you lose.`,
    describeRolls(game),
    describePlayers(game, stats),
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Who won, and how much. The loser's timeout is not mentioned: it comes only
 * once a rematch is off the table. A forfeit is lost by not rolling in time.
 */
export function formatGameOverMessage(
  game: GameState,
  {
    winnerId,
    loserId,
    isForfeit = false,
  }: { winnerId: string; loserId: string; isForfeit?: boolean },
  stats: EndGameDisplayStats | null,
) {
  const won = (stats?.winnerGold ?? 0) + (stats?.winnerPot ?? 0);
  const describeEnd = (
    userId: string,
    rank = "",
    change = "",
    streak: number | undefined,
  ) =>
    `${rank} <@${userId}>${change}${streak ? ` · ${formatStreak(streak)}` : ""}`.trim();
  return [
    `## 🏆 <@${winnerId}> wins${won > 0 ? ` ${formatGold(won)}` : "!"}`,
    isForfeit
      ? `<@${loserId}> took too long to roll and loses.`
      : `<@${loserId}> rolled **0** and loses.`,
    describeRolls(game),
    ...(stats
      ? [
          describeEnd(
            winnerId,
            stats.winnerRank,
            stats.winnerMmrChange,
            stats.winnerStreak,
          ),
          describeEnd(
            loserId,
            stats.loserRank,
            stats.loserMmrChange,
            stats.loserStreak,
          ),
        ]
      : []),
  ].join("\n");
}

// ─── Button Rows ──────────────────────────────────────────────────────

/**
 * The "Roll (0-N)" button row shown on every mid-game message.
 */
export function buildRollRow(gameId: string, maxNumber: number) {
  const rollButton = new ButtonBuilder()
    .setCustomId(`deathroll_roll_${gameId}`)
    .setLabel(`Roll 0–${maxNumber}`)
    .setStyle(ButtonStyle.Primary)
    .setEmoji("🎲");

  return [new ActionRowBuilder<ButtonBuilder>().addComponents(rollButton)];
}

/**
 * The Accept/Decline row shown on a freshly-created challenge.
 */
export function buildEngageDeclineRow(interactionId: string, label: string) {
  const engageButton = new ButtonBuilder()
    .setCustomId(`deathroll_engage_${interactionId}`)
    .setLabel(label)
    .setStyle(ButtonStyle.Danger)
    .setEmoji("🎲");

  const declineButton = new ButtonBuilder()
    .setCustomId(`deathroll_decline_${interactionId}`)
    .setLabel("Decline")
    .setStyle(ButtonStyle.Secondary)
    .setEmoji("❌");

  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      engageButton,
      declineButton,
    ),
  ];
}

/**
 * The Double-or-Nothing button. It says what is at stake: the timeout
 * doubles, and the pot, if there is one, is played for again as it is.
 */
export function buildDoubleOrNothingRow(
  game: GameState,
  winnerId: string,
  loserId: string,
) {
  const multiplier = (game.timeoutMultiplier || 1) * 2;
  const timeout = `${multiplier * BASE_TIMEOUT_MINUTES} min timeout`;
  const pot =
    game.wager > 0
      ? `, same ${formatGold(computeWagerPot(game.wager, 2))} pot`
      : "";

  const donButton = new ButtonBuilder()
    .setCustomId(
      `deathroll_don_agree_${winnerId}_${loserId}_${game.startingNumber}_${multiplier}`,
    )
    .setLabel(`Double or nothing: ${timeout}${pot}`)
    .setStyle(ButtonStyle.Danger)
    .setEmoji("🎰");

  return [new ActionRowBuilder<ButtonBuilder>().addComponents(donButton)];
}
