/**
 * In-memory game lifecycle state for deathroll: the activeGames /
 * activeCollectors maps, state-transition helpers, the button collectors,
 * and the win/loss handlers. Every state change is mirrored to Mongo via
 * persistence.ts so a restart can reconcile interrupted games.
 *
 * Every way out of a game ends in settleResult (someone won: saved and
 * paid) or voidGame (nobody did: the wagers go back). A game's seats and
 * turns are claimed before the first await, so two clicks at once cannot
 * both have them.
 */

import type {
  ButtonInteraction,
  ChatInputCommandInteraction,
  Collection,
  Guild,
  GuildMember,
  Message,
} from "discord.js";
import { isTimedOut } from "#root/services/discord/MemberFacts.ts";
import { STOPPED, tryTimeoutMember } from "../commandUtils.ts";
import {
  BASE_TIMEOUT,
  BASE_TIMEOUT_MINUTES,
  getMultiplierName,
} from "./mmr.ts";
import {
  buildEndGameData,
  fetchHeadToHead,
  fetchMidGameStats,
} from "./repository.ts";
import {
  buildDoubleOrNothingRow,
  buildRollRow,
  formatGameOverMessage,
  formatTurnMessage,
} from "./render.ts";
import { payGame, persistGameSnapshot, refundGame } from "./persistence.ts";
import {
  postGameMessage,
  postInChannel,
  replyPrivately,
  updateClicked,
} from "./posting.ts";
import { takeStake } from "../gold/goldEscrow.ts";
import { formatGold } from "../gold/goldMath.ts";
import { userInfoFromMember } from "../gold/goldRepository.ts";
import { settleGold } from "../gold/settlement.ts";
import type { GameResult, GameRoll, GameState } from "./types.ts";

/**
 * How long both players have to agree to Double or Nothing. One deadline
 * from the offer on: the message counts down to it, and the loser's
 * timeout waits for it.
 */
const DON_WINDOW_MS = 10 * 1000;

/** How long a challenge stays open, and a player has to roll. */
const IDLE_MS = 5 * 60 * 1000;

// ─── Active Game State ────────────────────────────────────────────────

// Store active games (gameId -> game state)
const activeGames = new Map<string, GameState>();
// Store active collectors (only .stop is ever called on them; the exact
// InteractionCollector generic varies with the message's cache type)
const activeCollectors = new Map<string, { stop(reason?: string): void }>();

/**
 * Registers a new game in memory and snapshots it for crash recovery.
 */
export function createGame(
  gameId: string,
  guildId: string,
  game: GameState,
  phase: "pending" | "active",
) {
  activeGames.set(gameId, game);
  void persistGameSnapshot(gameId, guildId, game, phase);
}

/**
 * Stops (and forgets) the collector for a game, if one is active.
 * "manually stopped" tells the end-handler not to run its timeout logic.
 */
function stopCollector(gameId: string) {
  const collector = activeCollectors.get(gameId);
  if (collector) {
    collector.stop(STOPPED);
    activeCollectors.delete(gameId);
  }
}

function otherPlayer(game: GameState, userId: string) {
  return userId === game.initiator ? (game.opponent as string) : game.initiator;
}

/**
 * Makes the first roll of a game, for whichever player a coin picks: from a
 * small number the one who rolls first loses more often than not.
 */
function openGame(game: GameState): GameRoll {
  const isOpponent = Math.random() < 0.5;
  return isOpponent
    ? takeTurn(game, game.opponent as string, game.opponentName)
    : takeTurn(game, game.initiator, game.initiatorName);
}

/**
 * Rolls 0..currentNumber, records it, and hands the turn on (to nobody
 * after a 0, which ends the game).
 */
function takeTurn(
  game: GameState,
  userId: string,
  username: string | null | undefined,
): GameRoll {
  const roll = Math.floor(Math.random() * (game.currentNumber + 1));
  const record = { userId, username, roll, maxNumber: game.currentNumber };
  game.rolls.push(record);
  game.currentTurn = roll === 0 ? null : otherPlayer(game, userId);
  if (roll > 0) game.currentNumber = roll;
  return record;
}

/**
 * Ends a game without a result: it closes at once, and everyone who staked
 * gold gets it back. Resolves with whether the refund went through; when
 * not, it is retried.
 */
export function voidGame(
  gameId: string,
  guildId: string,
  game: GameState,
  cause: string,
): Promise<boolean> {
  activeGames.delete(gameId);
  stopCollector(gameId);
  return settleGold(`voided deathroll ${gameId}`, () =>
    refundGame(gameId, guildId, game, cause),
  );
}

/** " (Xg wager refunded)" suffix for end-of-game notices, or "". */
function refundNotice(game: GameState, refunded: boolean) {
  if (game.wager <= 0) return "";
  return refunded
    ? ` (${formatGold(game.wager)} wager refunded)`
    : ` (${formatGold(game.wager)} wager on its way back)`;
}

/** Voids a game that can go no further and says so in one line. */
async function callOffGame(
  gameId: string,
  guildId: string,
  game: GameState,
  cause: string,
  channel: unknown,
) {
  const refunded = await voidGame(gameId, guildId, game, cause);
  const players = game.opponent
    ? `The deathroll between <@${game.initiator}> and <@${game.opponent}>`
    : `<@${game.initiator}>'s deathroll`;
  await postInChannel(channel, {
    content: `🎲 ${players} was called off.${refundNotice(game, refunded)}`,
    allowedMentions: { users: [] },
  });
}

// ─── Results ──────────────────────────────────────────────────────────

/**
 * Builds a game's outcome. Either player may have left the server
 * mid-game — the result must still be saved, so their names degrade to ids.
 */
async function describeResult(
  guild: Guild,
  winnerId: string,
  loserId: string,
  endReason?: string,
): Promise<GameResult> {
  const endedAt = Date.now();
  const describe = async (userId: string) => {
    const member = await guild.members.fetch(userId).catch(() => null);
    return {
      username: member?.user.username ?? userId,
      displayName: member?.displayName ?? userId,
    };
  };
  const [winnerInfo, loserInfo] = await Promise.all([
    describe(winnerId),
    describe(loserId),
  ]);
  return {
    endedAt,
    winnerId,
    loserId,
    winnerInfo,
    loserInfo,
    ...(endReason ? { endReason } : {}),
  };
}

/** Times the loser out. Resolves with whether they are now timed out. */
async function timeOutLoser(
  guild: Guild,
  game: GameState,
  loserId: string,
  how: string,
): Promise<boolean> {
  const loser = await guild.members.fetch(loserId).catch(() => null);
  if (!loser) {
    console.warn(
      `[deathroll] Loser ${loserId} left the server — timeout skipped`,
    );
    return false;
  }
  const duration = BASE_TIMEOUT * (game.timeoutMultiplier || 1);
  const result = await tryTimeoutMember(
    loser,
    duration,
    `Lost a deathroll game${how} (${duration / 60000}min)`,
  );
  if (!result.ok) {
    console.warn(
      `[deathroll] Could not time out loser ${loserId}: ${result.error}`,
    );
  }
  return result.ok;
}

/**
 * Saves a result and pays the winner. Resolves with whether it went
 * through; when not, it is retried, and the result written down first lets
 * a restart in between finish the payment instead of refunding the wagers.
 */
function settleResult(
  gameId: string,
  guildId: string,
  game: GameState,
  result: GameResult,
): Promise<boolean> {
  activeGames.delete(gameId);
  stopCollector(gameId);
  return settleGold(`deathroll ${gameId}`, async () => {
    // Without its message: there is nothing left on it to interrupt.
    const ended = { ...game, currentMessageId: null };
    const outcome = { pendingResult: result };
    await persistGameSnapshot(gameId, guildId, ended, "don_pending", outcome);
    await payGame(gameId, guildId, game, result);
  });
}

/** Said when a result stands but its gold has not been paid. */
const NOT_PAID = "\n-# 🪙 The winner's gold could not be paid yet.";

/** Said once a game's own timeout stands: only that one can be bought off. */
const RANSOM_HINT =
  "\n-# 💰 /gold ransom can buy the loser out of their timeout";

/** Said once the loser serves the game's timeout. */
function describeTimeout(game: GameState, loserId: string) {
  const minutes = (game.timeoutMultiplier || 1) * BASE_TIMEOUT_MINUTES;
  return `<@${loserId}> has been timed out for ${minutes} minutes.${RANSOM_HINT}`;
}

/**
 * Concludes a finished game on its own message: the loser is timed out,
 * the result saved, and the message says what became of both.
 */
async function concludeGame(
  message: Message,
  guild: Guild,
  gameId: string,
  game: GameState,
  result: GameResult,
  closing: (timedOut: boolean) => string,
  how: string,
) {
  const timedOut = await timeOutLoser(guild, game, result.loserId, how);
  const content = closing(timedOut);
  await message.edit({ content, components: [] }).catch(() => {});
  const paid = await settleResult(gameId, guild.id, game, result);
  if (!paid) {
    await message.edit({ content: content + NOT_PAID }).catch(() => {});
  }
}

// ─── Showing Rolls ────────────────────────────────────────────────────

/**
 * Posts a roll with the next player's button, or the game's end after a 0.
 * Resolves with false when the roll could not be posted anywhere: then
 * nobody can go on, and the caller decides what becomes of the game.
 */
async function showRoll(
  buttonInteraction: ButtonInteraction,
  gameId: string,
  game: GameState,
  roll: GameRoll,
): Promise<boolean> {
  const guild = buttonInteraction.guild!;
  if (roll.roll === 0) {
    await showGameOver(buttonInteraction, gameId, game, roll);
    return true;
  }

  const stats = await fetchMidGameStats(
    guild.id,
    game.initiator,
    game.opponent as string,
  );
  const message = await postGameMessage(buttonInteraction, {
    content: formatTurnMessage(game, stats),
    components: buildRollRow(gameId, roll.roll),
    allowedMentions: { users: [game.currentTurn as string] },
  });
  if (!message) return false;

  game.currentMessageId = message.id;
  void persistGameSnapshot(gameId, guild.id, game, "active");
  createRollCollector(message, gameId, guild);
  return true;
}

/** Shows a roll, or calls the game off when it cannot be shown. */
async function showRollOrCallOff(
  buttonInteraction: ButtonInteraction,
  gameId: string,
  game: GameState,
  roll: GameRoll,
) {
  if (await showRoll(buttonInteraction, gameId, game, roll)) return;
  await callOffGame(
    gameId,
    buttonInteraction.guild!.id,
    game,
    "roll not posted",
    buttonInteraction.channel,
  );
}

/**
 * Announces the winner and offers Double or Nothing. Without a message to
 * put the offer on, the result stands.
 */
async function showGameOver(
  buttonInteraction: ButtonInteraction,
  gameId: string,
  game: GameState,
  roll: GameRoll,
) {
  const guild = buttonInteraction.guild!;
  const loserId = roll.userId;
  const winnerId = otherPlayer(game, loserId);
  const [result, endGameData] = await Promise.all([
    describeResult(guild, winnerId, loserId),
    buildEndGameData(guild.id, game, winnerId, loserId),
  ]);
  const message = await postGameMessage(buttonInteraction, {
    content: formatGameOverMessage(game, { winnerId, loserId }, endGameData),
    components: buildDoubleOrNothingRow(game, winnerId, loserId),
    allowedMentions: { users: [winnerId] },
  });
  if (!message) {
    await timeOutLoser(guild, game, loserId, "");
    await settleResult(gameId, guild.id, game, result);
    return;
  }

  activeGames.delete(gameId);
  // Snapshot the determined-but-unsaved outcome so a restart can apply the
  // timeout and record the result.
  game.currentMessageId = message.id;
  void persistGameSnapshot(gameId, guild.id, game, "don_pending", {
    pendingTimeout: {
      loserId,
      timeoutDuration: BASE_TIMEOUT * (game.timeoutMultiplier || 1),
    },
    pendingResult: result,
  });
  createDoubleOrNothingCollector(message, guild, gameId, game, result);
}

// ─── Double or Nothing ────────────────────────────────────────────────

export function createDoubleOrNothingCollector(
  message: Message,
  guild: Guild,
  gameId: string,
  game: GameState,
  result: GameResult,
) {
  const { winnerId, loserId } = result;
  const collector = message.createMessageComponentCollector({
    time: DON_WINDOW_MS,
  });

  const agreed = new Set<string>();
  const baseContent = message.content;
  const multiplierName = getMultiplierName((game.timeoutMultiplier || 1) * 2);

  // Single edit with Discord's relative timestamp markup — the client
  // renders a live countdown, so no per-second edits (rate-limit safe).
  const expiresAtUnix = Math.floor((Date.now() + DON_WINDOW_MS) / 1000);
  const countdownLine = `\n-# ⏱️ Expires <t:${expiresAtUnix}:R> — both players must agree...`;
  void message.edit({ content: baseContent + countdownLine }).catch(() => {});

  /** The rematch did not happen: this result is final. */
  const conclude = (reason: string, how: string) =>
    concludeGame(
      message,
      guild,
      gameId,
      game,
      result,
      (timedOut) =>
        `${baseContent}\n-# ${reason} ` +
        (timedOut ? describeTimeout(game, loserId) : "The result stands."),
      how,
    );

  collector.on("collect", async (buttonInteraction: ButtonInteraction) => {
    const userId = buttonInteraction.user.id;
    if (userId !== winnerId && userId !== loserId) {
      return replyPrivately(
        buttonInteraction,
        "🎲 Only the two players can agree to Double or Nothing!",
      );
    }
    if (agreed.has(userId)) {
      return replyPrivately(
        buttonInteraction,
        "🎲 You already agreed! Waiting for the other player.",
      );
    }
    agreed.add(userId);

    // If only one player has agreed, update the message and wait
    if (agreed.size < 2) {
      const otherId = userId === winnerId ? loserId : winnerId;
      return updateClicked(buttonInteraction, {
        content:
          baseContent +
          `\n\n🎰 <@${userId}> wants **${multiplierName} or Nothing**! <@${otherId}>, click the button to agree.` +
          countdownLine,
      });
    }

    // Both players agreed — start DoN!
    collector.stop(STOPPED);
    const started = await startDoubleOrNothing(
      buttonInteraction,
      gameId,
      game,
      result,
      `${baseContent}\n\n✅ Both players agreed to **${multiplierName} or Nothing**! 🎰`,
    ).catch((error: unknown) => {
      console.error("Error starting Double or Nothing:", error);
      return false;
    });
    if (!started) {
      activeGames.delete(gameId);
      stopCollector(gameId);
      await conclude(`🎲 ${multiplierName} or Nothing can't be played.`, "");
    }
  });

  collector.on(
    "end",
    async (
      _collected: Collection<string, ButtonInteraction>,
      reason: string,
    ) => {
      if (reason === STOPPED) return;
      await conclude("⏱️ Time's up!", " — Double or Nothing expired");
    },
  );
}

/** A player can be made to serve the timeout they are about to play for. */
function canBeTimedOut(member: GuildMember | null): member is GuildMember {
  return member !== null && member.moderatable && !isTimedOut(member);
}

/**
 * Starts the rematch in place of the first result: same game, same stakes,
 * doubled timeout, a coin deciding who rolls first. Resolves with false when it
 * cannot be played. The snapshot keeps the first result until the rematch
 * is on the board, and replaces it in one write.
 */
async function startDoubleOrNothing(
  buttonInteraction: ButtonInteraction,
  gameId: string,
  game: GameState,
  { winnerId, loserId }: GameResult,
  agreement: string,
): Promise<boolean> {
  const guild = buttonInteraction.guild!;
  const [loser, winner] = await Promise.all(
    [loserId, winnerId].map((userId) =>
      guild.members.fetch(userId).catch(() => null),
    ),
  );
  if (!canBeTimedOut(loser) || !canBeTimedOut(winner)) {
    await replyPrivately(
      buttonInteraction,
      "🎲 One of the players can't be timed out anymore!",
    );
    return false;
  }

  const rematch: GameState = {
    initiator: loserId,
    initiatorName: loser.user.username,
    opponent: winnerId,
    opponentName: winner.user.username,
    targetUserId: winnerId,
    currentNumber: game.startingNumber,
    currentTurn: null,
    messageId: buttonInteraction.message.id,
    channelId: buttonInteraction.channelId,
    startingNumber: game.startingNumber,
    rolls: [],
    startedAt: Date.now(),
    currentMessageId: null,
    timeoutMultiplier: (game.timeoutMultiplier || 1) * 2,
    // The wagers ride the DoN chain: the first result was never saved, so
    // the pot pays out on this game's result instead.
    wager: game.wager,
    stakes: game.stakes,
    h2h: await fetchHeadToHead(guild.id, loserId, winnerId),
  };
  activeGames.set(gameId, rematch);
  const roll = openGame(rematch);

  await updateClicked(buttonInteraction, {
    content: agreement,
    components: [],
  });
  return showRoll(buttonInteraction, gameId, rematch, roll);
}

// ─── Collectors ───────────────────────────────────────────────────────

/** Runs a click's handler; a handler that breaks calls the game off. */
async function runOrCallOff(
  buttonInteraction: ButtonInteraction,
  gameId: string,
  handle: (
    buttonInteraction: ButtonInteraction,
    gameId: string,
  ) => Promise<unknown>,
) {
  try {
    await handle(buttonInteraction, gameId);
  } catch (error: unknown) {
    console.error("Error handling a deathroll button:", error);
    const game = activeGames.get(gameId);
    if (!game) return;
    await callOffGame(
      gameId,
      buttonInteraction.guild!.id,
      game,
      "button handler failed",
      buttonInteraction.channel,
    );
  }
}

export function createRollCollector(
  message: Message,
  gameId: string,
  guild: Guild,
) {
  const collector = message.createMessageComponentCollector({ idle: IDLE_MS });
  activeCollectors.set(gameId, collector);

  collector.on("collect", (buttonInteraction: ButtonInteraction) =>
    runOrCallOff(buttonInteraction, gameId, handleRollButton),
  );

  collector.on(
    "end",
    async (
      _collected: Collection<string, ButtonInteraction>,
      reason: string,
    ) => {
      const game = activeGames.get(gameId);
      if (reason === STOPPED || !game) return;
      if (reason === "idle" && game.opponent && game.currentTurn) {
        await forfeitGame(message, guild, gameId, game, game.currentTurn);
        return;
      }
      // The message was taken away (deleted, or its channel was): nobody
      // had the chance to roll, so nobody lost.
      await callOffGame(
        gameId,
        guild.id,
        game,
        `game message lost (${reason})`,
        message.channel,
      );
    },
  );
}

/** The player whose turn it is did not roll in time and loses. */
async function forfeitGame(
  message: Message,
  guild: Guild,
  gameId: string,
  game: GameState,
  loserId: string,
) {
  activeGames.delete(gameId);
  activeCollectors.delete(gameId);
  const winnerId = otherPlayer(game, loserId);
  const [result, endGameData] = await Promise.all([
    describeResult(guild, winnerId, loserId, "timeout"),
    buildEndGameData(guild.id, game, winnerId, loserId),
  ]);
  const ending = { winnerId, loserId, isForfeit: true };
  const content = formatGameOverMessage(game, ending, endGameData);
  await concludeGame(
    message,
    guild,
    gameId,
    game,
    result,
    (timedOut) =>
      timedOut ? `${content}\n-# ${describeTimeout(game, loserId)}` : content,
    " on timeout",
  );
}

/**
 * Creates the accept/decline collector for a freshly-posted challenge.
 * Moved out of executeDeathroll so lifecycle state stays in this module.
 */
export function createEngageCollector(
  reply: Message,
  gameId: string,
  interaction: ChatInputCommandInteraction,
) {
  const collector = reply.createMessageComponentCollector({ idle: IDLE_MS });
  activeCollectors.set(gameId, collector);

  collector.on("collect", (buttonInteraction: ButtonInteraction) =>
    runOrCallOff(
      buttonInteraction,
      gameId,
      buttonInteraction.customId.startsWith("deathroll_decline_")
        ? handleDeclineButton
        : handleEngageButton,
    ),
  );

  collector.on(
    "end",
    async (
      _collected: Collection<string, ButtonInteraction>,
      reason: string,
    ) => {
      const game = activeGames.get(gameId);
      if (reason === STOPPED || !game) return;
      // Someone accepted at the last moment: if they get in, the game is
      // on. Not when the challenge itself was taken away: then their stake
      // goes back with the initiator's.
      game.withdrawn = reason !== "idle";
      const accepted = await game.acceptance;
      if (!activeGames.has(gameId)) return;

      const guildId = interaction.guild!.id;
      if (game.withdrawn) {
        await callOffGame(
          gameId,
          guildId,
          game,
          `challenge lost (${reason})`,
          interaction.channel,
        );
        return;
      }
      if (accepted) return;
      const refunded = await voidGame(
        gameId,
        guildId,
        game,
        "challenge expired",
      );
      const expired = {
        content: `🎲 <@${game.initiator}>'s deathroll expired - no one engaged!${refundNotice(game, refunded)}`,
        components: [],
      };
      await interaction
        .editReply(expired)
        .catch(() => reply.edit(expired))
        .catch(() => {});
    },
  );
}

// ─── Button Handlers ──────────────────────────────────────────────────

const NO_LONGER_ACTIVE = "🎲 This game is no longer active!";

/** Why this member cannot answer the challenge, or null when they can. */
function refuseAnswer(game: GameState, userId: string) {
  if (game.targetUserId && userId !== game.targetUserId) {
    return "🎲 This challenge is not for you!";
  }
  if (game.opponent) return "🎲 This game is already in progress!";
  if (game.acceptance) {
    return "🎲 Someone is already accepting this challenge!";
  }
  return null;
}

async function handleDeclineButton(
  buttonInteraction: ButtonInteraction,
  gameId: string,
) {
  const game = activeGames.get(gameId);
  if (!game) return replyPrivately(buttonInteraction, NO_LONGER_ACTIVE);
  const refusal = refuseAnswer(game, buttonInteraction.user.id);
  if (refusal) return replyPrivately(buttonInteraction, refusal);

  const refunded = await voidGame(
    gameId,
    buttonInteraction.guild!.id,
    game,
    "declined",
  );
  await updateClicked(buttonInteraction, {
    content: `🎲 <@${game.initiator}>'s deathroll from **${game.startingNumber}** was denied by <@${buttonInteraction.user.id}>!${refundNotice(game, refunded)}`,
    components: [],
  });
}

async function handleEngageButton(
  buttonInteraction: ButtonInteraction,
  gameId: string,
) {
  const game = activeGames.get(gameId);
  if (!game) return replyPrivately(buttonInteraction, NO_LONGER_ACTIVE);
  const { id: userId, username } = buttonInteraction.user;
  const refusal =
    userId === game.initiator
      ? "🎲 You can't play against yourself!"
      : refuseAnswer(game, userId);
  if (refusal) return replyPrivately(buttonInteraction, refusal);

  game.acceptance = admitOpponent(buttonInteraction, gameId, game);
  const admitted = await game.acceptance;
  if (game.withdrawn) return;
  if (!admitted) {
    game.acceptance = null;
    return;
  }

  stopCollector(gameId);
  game.opponent = userId;
  game.opponentName = username;
  game.h2h = await fetchHeadToHead(
    buttonInteraction.guild!.id,
    game.initiator,
    userId,
  );
  const roll = openGame(game);

  await buttonInteraction.deferUpdate().catch(() => {});
  await buttonInteraction.message.delete().catch(() => {});
  await showRollOrCallOff(buttonInteraction, gameId, game, roll);
}

/**
 * Checks both players and takes the acceptor's stake. Resolves with
 * whether they are in; when not, the challenge stays open for someone else
 * (unless its initiator is gone). Never rejects.
 */
async function admitOpponent(
  buttonInteraction: ButtonInteraction,
  gameId: string,
  game: GameState,
): Promise<boolean> {
  const guild = buttonInteraction.guild!;
  const initiatorMember = await guild.members
    .fetch(game.initiator)
    .catch(() => null);
  if (!initiatorMember) {
    const refunded = await voidGame(gameId, guild.id, game, "initiator left");
    await updateClicked(buttonInteraction, {
      content: `🎲 <@${game.initiator}>'s deathroll has ended - they left the server!${refundNotice(game, refunded)}`,
      components: [],
    });
    return false;
  }

  const opponentMember = buttonInteraction.member as GuildMember | null;
  const unfit = !initiatorMember.moderatable
    ? `🎲 The game initiator can't be timed out (they have higher permissions)!`
    : !opponentMember?.moderatable
      ? `🎲 You can't deathroll (you have higher permissions)!`
      : null;
  if (unfit) {
    await buttonInteraction.reply({ content: unfit }).catch(() => {});
    return false;
  }
  if (game.wager <= 0) return true;

  const stake = {
    userId: buttonInteraction.user.id,
    stakeKey: buttonInteraction.id,
    amount: game.wager,
  };
  const debit = await takeStake(
    guild.id,
    stake,
    "deathroll_wager",
    "deathroll_refund",
    {
      userInfo: userInfoFromMember(opponentMember, buttonInteraction.user),
      meta: { gameId },
    },
  );
  if (!debit.ok) {
    await replyPrivately(
      buttonInteraction,
      debit.error === "insufficient"
        ? `🎲 You need ${formatGold(game.wager)} to accept this deathroll! Check /gold balance.`
        : "🎲 Couldn't take your wager — please try again.",
    );
    return false;
  }
  const { userId, stakeKey } = stake;
  game.stakes = [...(game.stakes ?? []), { userId, stakeKey }];
  return true;
}

async function handleRollButton(
  buttonInteraction: ButtonInteraction,
  gameId: string,
) {
  const game = activeGames.get(gameId);
  if (!game) return replyPrivately(buttonInteraction, NO_LONGER_ACTIVE);
  const { id: userId, username } = buttonInteraction.user;
  if (userId !== game.currentTurn) {
    return replyPrivately(buttonInteraction, "🎲 It's not your turn!");
  }

  stopCollector(gameId);
  const roll = takeTurn(game, userId, username);

  const oldMessage = buttonInteraction.message;
  await updateClicked(buttonInteraction, { components: [] });
  setTimeout(() => {
    oldMessage.delete().catch(() => {});
  }, 500);

  await showRollOrCallOff(buttonInteraction, gameId, game, roll);
}
