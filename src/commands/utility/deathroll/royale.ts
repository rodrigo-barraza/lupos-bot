/**
 * Deathroll Royale — multiplayer battle-royale deathroll.
 *
 * Lobby: players join via button (paying the optional gold wager up
 * front). On start, turn order is shuffled and everyone rolls in
 * sequence from the starting number; rolling 0 eliminates you (1min
 * timeout sting) and resets the number for the survivors. Last player
 * standing wins the pot; the final loser eats the classic 5min timeout.
 *
 * The rules are a pure state machine of their own (royaleState).
 */

import { PermissionFlagsBits } from "discord.js";
import type {
  ButtonInteraction,
  ChatInputCommandInteraction,
  Collection,
  Guild,
  GuildMember,
  Message,
} from "discord.js";
import { STOPPED, tryTimeoutMember } from "../commandUtils.ts";
import { fetchWallet, userInfoFromMember } from "../gold/goldRepository.ts";
import { computeRoyalePot, formatGold } from "../gold/goldMath.ts";
import { BASE_TIMEOUT, BASE_TIMEOUT_MINUTES } from "./mmr.ts";
import {
  postGameMessage,
  postInChannel,
  replyPrivately,
  updateClicked,
} from "./posting.ts";
import type { PostMessage } from "./posting.ts";
import {
  persistRoyaleSnapshot,
  refundRoyale,
  returnEntry,
  settleRoyale,
  takeEntry,
} from "./royalePersistence.ts";
import {
  MIN_ROYALE_PLAYERS,
  DEFAULT_ROYALE_PLAYERS,
  applyRoyaleRoll,
  createRoyaleState,
  eliminateRoyalePlayer,
  isEliminated,
  startRoyale,
} from "./royaleState.ts";
import type {
  RoyaleElimination,
  RoyalePlayer,
  RoyaleRollEvent,
  RoyaleState,
} from "./royaleState.ts";
import {
  buildRoyaleLobbyRow,
  buildRoyaleRollRow,
  formatRoyaleGame,
  formatRoyaleLobby,
  playerMention,
} from "./royaleView.ts";

// ─── Constants ────────────────────────────────────────────────────────

/** How long the lobby stays open before expiring. */
const LOBBY_LIFETIME_MS = 3 * 60 * 1000;
/** How long a player gets to roll before forfeiting. */
const TURN_IDLE_MS = 2 * 60 * 1000;
/** Timeout sting for a mid-game elimination (the final loser gets the
 * full 1v1 BASE_TIMEOUT instead). */
const ELIMINATION_TIMEOUT_MS = 60 * 1000;
// ─── Live Game Registry ───────────────────────────────────────────────

const activeRoyales = new Map<string, RoyaleState>();
const activeRoyaleCollectors = new Map<
  string,
  { stop(reason?: string): void }
>();

function stopRoyaleCollector(gameId: string) {
  const collector = activeRoyaleCollectors.get(gameId);
  if (collector) {
    collector.stop(STOPPED);
    activeRoyaleCollectors.delete(gameId);
  }
}

/** Takes a royale off the board: from here on every click finds it closed. */
function closeRoyale(gameId: string, state: RoyaleState) {
  state.phase = "done";
  activeRoyales.delete(gameId);
  stopRoyaleCollector(gameId);
}

/** Ends a royale nobody won: it closes at once and every wager goes back. */
function voidRoyale(gameId: string, state: RoyaleState, cause: string) {
  closeRoyale(gameId, state);
  return refundRoyale(gameId, state, cause);
}

function refundNotice(state: RoyaleState, refunded: boolean) {
  if (state.wager <= 0) return "";
  return refunded
    ? " All wagers refunded."
    : " All wagers are on their way back.";
}

/** Voids a royale that can go no further and says so in one line. */
async function callOffRoyale(
  gameId: string,
  state: RoyaleState,
  cause: string,
  channel: unknown,
) {
  const refunded = await voidRoyale(gameId, state, cause);
  await postInChannel(channel, {
    content: `⚔️ ${playerMention(state.hostId)}'s deathroll royale was called off.${refundNotice(state, refunded)}`,
    allowedMentions: { users: [] },
  });
}

// ─── Command Handler ──────────────────────────────────────────────────

/**
 * /deathrollroyale command handler — posts the lobby.
 */
export async function executeDeathrollRoyale(
  interaction: ChatInputCommandInteraction,
) {
  const startingNumber = interaction.options.getInteger("number") || 100;
  const wager = interaction.options.getInteger("wager") || 0;
  const maxPlayers =
    interaction.options.getInteger("max_players") || DEFAULT_ROYALE_PLAYERS;

  await interaction.deferReply();

  if (
    !interaction.guild!.members.me?.permissions.has(
      PermissionFlagsBits.ModerateMembers,
    )
  ) {
    return interaction.editReply({
      content: "⚔️ I don't have permission to timeout members!",
    });
  }

  const member = interaction.member as GuildMember;
  if (!member || !member.moderatable) {
    return interaction.editReply({
      content:
        "⚔️ You can't be timed out (you have higher permissions), so you can't host a royale!",
    });
  }

  const host = {
    userId: interaction.user.id,
    stakeKey: interaction.id,
    ...userInfoFromMember(member, interaction.user),
  };
  const state = createRoyaleState({
    guildId: interaction.guild!.id,
    channelId: interaction.channelId,
    host,
    startingNumber,
    wager,
    maxPlayers,
    now: Date.now(),
  });
  const gameId = `${interaction.channelId}_${interaction.id}`;

  // The host pays their wager up front, exactly like a joiner.
  const entry = await takeEntry(state, host, gameId);
  if (!entry.ok) {
    return interaction.editReply({
      content:
        entry.error === "insufficient"
          ? `⚔️ You don't have ${formatGold(wager)} to wager! Check /gold balance.`
          : "⚔️ Couldn't take your wager — please try again.",
    });
  }

  try {
    const expiresAtUnix = Math.floor((Date.now() + LOBBY_LIFETIME_MS) / 1000);
    const reply = await interaction.editReply({
      content: formatRoyaleLobby(state, expiresAtUnix),
      components: buildRoyaleLobbyRow(interaction.id, wager),
    });
    state.currentMessageId = reply.id;
    activeRoyales.set(gameId, state);
    void persistRoyaleSnapshot(gameId, state);
    createLobbyCollector(reply, gameId, expiresAtUnix);
  } catch (error: unknown) {
    // Nobody can join a lobby that was not posted.
    await voidRoyale(gameId, state, "lobby not posted");
    throw error;
  }
}

// ─── Lobby Collector ──────────────────────────────────────────────────

function createLobbyCollector(
  message: Message,
  gameId: string,
  expiresAtUnix: number,
) {
  const collector = message.createMessageComponentCollector({
    time: LOBBY_LIFETIME_MS,
  });
  activeRoyaleCollectors.set(gameId, collector);

  collector.on("collect", async (buttonInteraction: ButtonInteraction) => {
    try {
      const customId = buttonInteraction.customId;
      if (customId.startsWith("droyale_join_")) {
        await handleJoin(buttonInteraction, gameId, expiresAtUnix);
      } else if (customId.startsWith("droyale_leave_")) {
        await handleLeave(buttonInteraction, gameId, expiresAtUnix);
      } else if (customId.startsWith("droyale_start_")) {
        await handleStart(buttonInteraction, gameId);
      } else if (customId.startsWith("droyale_cancel_")) {
        await handleCancel(buttonInteraction, gameId);
      }
    } catch (error: unknown) {
      await callOffBroken(error, gameId, buttonInteraction.channel);
    }
  });

  collector.on(
    "end",
    async (
      _collected: Collection<string, ButtonInteraction>,
      reason: string,
    ) => {
      const state = activeRoyales.get(gameId);
      if (reason === STOPPED || !state || state.phase !== "lobby") return;
      if (reason !== "time") {
        const cause = `lobby lost (${reason})`;
        await callOffRoyale(gameId, state, cause, message.channel);
        return;
      }
      const refunded = await voidRoyale(gameId, state, "lobby expired");
      await message
        .edit({
          content:
            `⚔️ ${playerMention(state.hostId)}'s deathroll royale expired — not enough fighters showed up!` +
            refundNotice(state, refunded),
          components: [],
        })
        .catch(() => {});
    },
  );
}

/** A button handler broke: the royale is called off rather than stuck. */
async function callOffBroken(error: unknown, gameId: string, channel: unknown) {
  console.error("Error handling a royale button:", error);
  const state = activeRoyales.get(gameId);
  if (state)
    await callOffRoyale(gameId, state, "button handler failed", channel);
}

/** The royale while its lobby takes players; tells the clicker when not. */
async function findOpenLobby(
  buttonInteraction: ButtonInteraction,
  gameId: string,
) {
  const state = activeRoyales.get(gameId);
  if (state?.phase === "lobby") return state;
  await replyPrivately(buttonInteraction, "⚔️ This royale is no longer open!");
  return null;
}

/** Why this member cannot join, or null when they can. */
function refuseJoin(state: RoyaleState, userId: string, member: GuildMember) {
  if (state.players.some((p: RoyalePlayer) => p.userId === userId)) {
    return "⚔️ You're already in! Waiting for the host to start.";
  }
  if (state.joining.has(userId)) return "⚔️ You're already being let in!";
  if (state.players.length + state.joining.size >= state.maxPlayers) {
    return "⚔️ This royale is full!";
  }
  return member?.moderatable
    ? null
    : "⚔️ You can't be timed out (higher permissions), so you can't join!";
}

async function handleJoin(
  buttonInteraction: ButtonInteraction,
  gameId: string,
  expiresAtUnix: number,
) {
  const state = await findOpenLobby(buttonInteraction, gameId);
  if (!state) return;
  const userId = buttonInteraction.user.id;
  const member = buttonInteraction.member as GuildMember;
  const refusal = refuseJoin(state, userId, member);
  if (refusal) return replyPrivately(buttonInteraction, refusal);

  const player = {
    userId,
    stakeKey: buttonInteraction.id,
    ...userInfoFromMember(member, buttonInteraction.user),
  };
  state.joining.add(userId);
  const entry = await takeEntry(state, player, gameId);
  state.joining.delete(userId);
  if (!entry.ok) {
    return replyPrivately(
      buttonInteraction,
      entry.error === "insufficient"
        ? `⚔️ You need ${formatGold(state.wager)} to enter! Check /gold balance.`
        : "⚔️ Couldn't take your wager — please try again.",
    );
  }
  if (state.phase !== "lobby") {
    const refunded = await returnEntry(state, player, gameId, "lobby closed");
    const wagerNote = refunded
      ? " Your wager was refunded."
      : " Your wager is on its way back.";
    return replyPrivately(
      buttonInteraction,
      `⚔️ The lobby closed before you got in!${state.wager > 0 ? wagerNote : ""}`,
    );
  }

  state.players.push(player);
  void persistRoyaleSnapshot(gameId, state);
  if (state.players.length >= state.maxPlayers) {
    await beginRoyale(buttonInteraction, gameId, state);
    return;
  }
  await updateClicked(buttonInteraction, {
    content: formatRoyaleLobby(state, expiresAtUnix),
  });
}

async function handleLeave(
  buttonInteraction: ButtonInteraction,
  gameId: string,
  expiresAtUnix: number,
) {
  const state = await findOpenLobby(buttonInteraction, gameId);
  if (!state) return;
  const userId = buttonInteraction.user.id;
  if (userId === state.hostId) {
    return replyPrivately(
      buttonInteraction,
      "⚔️ You're the host — use Cancel to call the whole thing off.",
    );
  }
  const index = state.players.findIndex(
    (p: RoyalePlayer) => p.userId === userId,
  );
  if (index === -1) {
    return replyPrivately(buttonInteraction, "⚔️ You're not in this royale!");
  }

  const [player] = state.players.splice(index, 1);
  void persistRoyaleSnapshot(gameId, state);
  await returnEntry(state, player, gameId, "left the lobby");
  // The royale may have started or closed while the wager went back.
  if (state.phase !== "lobby") {
    await buttonInteraction.deferUpdate().catch(() => {});
    return;
  }
  await updateClicked(buttonInteraction, {
    content: formatRoyaleLobby(state, expiresAtUnix),
  });
}

async function handleStart(
  buttonInteraction: ButtonInteraction,
  gameId: string,
) {
  const state = await findOpenLobby(buttonInteraction, gameId);
  if (!state) return;
  if (buttonInteraction.user.id !== state.hostId) {
    return replyPrivately(
      buttonInteraction,
      "⚔️ Only the host can start the royale!",
    );
  }
  if (state.players.length < MIN_ROYALE_PLAYERS) {
    return replyPrivately(
      buttonInteraction,
      `⚔️ You need at least ${MIN_ROYALE_PLAYERS} players to start!`,
    );
  }
  await beginRoyale(buttonInteraction, gameId, state);
}

async function handleCancel(
  buttonInteraction: ButtonInteraction,
  gameId: string,
) {
  const state = await findOpenLobby(buttonInteraction, gameId);
  if (!state) return;
  if (buttonInteraction.user.id !== state.hostId) {
    return replyPrivately(
      buttonInteraction,
      "⚔️ Only the host can cancel the royale!",
    );
  }

  const refunded = await voidRoyale(gameId, state, "cancelled");
  await updateClicked(buttonInteraction, {
    content:
      `⚔️ ${playerMention(state.hostId)}'s deathroll royale was cancelled.` +
      refundNotice(state, refunded),
    components: [],
  });
}

// ─── Game Flow ────────────────────────────────────────────────────────

/** Locks the lobby at once, then shows the first turn. */
async function beginRoyale(
  buttonInteraction: ButtonInteraction,
  gameId: string,
  state: RoyaleState,
) {
  stopRoyaleCollector(gameId);
  startRoyale(state, Date.now());
  void persistRoyaleSnapshot(gameId, state);

  await buttonInteraction.deferUpdate().catch(() => {});
  await buttonInteraction.message.delete().catch(() => {});

  const banner = `🎲 **The royale begins!** ${state.players.length} fighters enter — turn order is shuffled.`;
  await postRoyaleTurn(
    (message) => postGameMessage(buttonInteraction, message),
    buttonInteraction.channel,
    buttonInteraction.guild!,
    gameId,
    state,
    banner,
  );
}

/** Shows whose turn it is, or calls the royale off when it cannot. */
async function postRoyaleTurn(
  post: PostMessage,
  channel: unknown,
  guild: Guild,
  gameId: string,
  state: RoyaleState,
  banner: string | null,
) {
  const message = await post({
    content: formatRoyaleGame(state, banner),
    components: buildRoyaleRollRow(gameId, state.currentNumber),
    allowedMentions: { users: [state.currentTurn as string] },
  });
  if (!message) {
    await callOffRoyale(gameId, state, "turn not posted", channel);
    return;
  }
  state.currentMessageId = message.id;
  void persistRoyaleSnapshot(gameId, state);
  createRoyaleRollCollector(message, gameId, guild);
}

function createRoyaleRollCollector(
  message: Message,
  gameId: string,
  guild: Guild,
) {
  const collector = message.createMessageComponentCollector({
    idle: TURN_IDLE_MS,
  });
  activeRoyaleCollectors.set(gameId, collector);

  collector.on("collect", async (buttonInteraction: ButtonInteraction) => {
    try {
      await handleRoyaleRoll(buttonInteraction, gameId, guild);
    } catch (error: unknown) {
      await callOffBroken(error, gameId, buttonInteraction.channel);
    }
  });

  collector.on(
    "end",
    async (
      _collected: Collection<string, ButtonInteraction>,
      reason: string,
    ) => {
      const state = activeRoyales.get(gameId);
      if (reason === STOPPED || state?.phase !== "active") return;
      if (reason !== "idle") {
        // The message was taken away (deleted, or its channel was): the
        // player had no chance to roll, so nobody lost.
        const cause = `game message lost (${reason})`;
        await callOffRoyale(gameId, state, cause, message.channel);
        return;
      }
      try {
        await forfeitTurn(message, gameId, guild, state);
      } catch (error: unknown) {
        await callOffBroken(error, gameId, message.channel);
      }
    },
  );
}

/** Turn timer expired — the current player forfeits. */
async function forfeitTurn(
  message: Message,
  gameId: string,
  guild: Guild,
  state: RoyaleState,
) {
  const afkPlayerId = state.currentTurn as string;
  const event = eliminateRoyalePlayer(state, afkPlayerId, true);
  activeRoyaleCollectors.delete(gameId);
  await message.edit({ components: [] }).catch(() => {});

  const post: PostMessage = (next) => postInChannel(message.channel, next);
  if (event.type === "winner") {
    await finishRoyale(guild, post, state, gameId, event);
    return;
  }
  // The turn that was not taken already says enough: no timeout is named.
  await applyEliminationSting(guild, afkPlayerId, true, false);
  const banner = `⏱️ ${playerMention(afkPlayerId)} took too long and forfeits! 💀 Number resets to **${state.startingNumber}**.`;
  await postRoyaleTurn(post, message.channel, guild, gameId, state, banner);
}

async function handleRoyaleRoll(
  buttonInteraction: ButtonInteraction,
  gameId: string,
  guild: Guild,
) {
  const state = activeRoyales.get(gameId);
  if (!state || state.phase !== "active") {
    return replyPrivately(
      buttonInteraction,
      "⚔️ This royale is no longer active!",
    );
  }

  const userId = buttonInteraction.user.id;
  if (isEliminated(state, userId)) {
    return replyPrivately(
      buttonInteraction,
      "💀 You've been eliminated — spectate and cope!",
    );
  }
  if (userId !== state.currentTurn) {
    return replyPrivately(buttonInteraction, "⚔️ It's not your turn!");
  }

  stopRoyaleCollector(gameId);

  const roll = Math.floor(Math.random() * (state.currentNumber + 1));
  const event = applyRoyaleRoll(state, roll);

  const oldMessage = buttonInteraction.message;
  await updateClicked(buttonInteraction, { components: [] });
  setTimeout(() => {
    oldMessage.delete().catch(() => {});
  }, 500);

  const post: PostMessage = (message) =>
    postGameMessage(buttonInteraction, message);
  if (event.type === "winner") {
    await finishRoyale(guild, post, state, gameId, event);
    return;
  }

  let banner: string | null = null;
  if (event.type === "eliminated") {
    const stung = await applyEliminationSting(
      guild,
      event.userId,
      false,
      false,
    );
    banner = `💥 ${playerMention(event.userId)} rolled **0** and is ELIMINATED!${stung ? " (1min timeout)" : ""} Number resets to **${state.startingNumber}**.`;
  }
  await postRoyaleTurn(
    post,
    buttonInteraction.channel,
    guild,
    gameId,
    state,
    banner,
  );
}

/**
 * Times out an eliminated player: 1 minute for a mid-game death, the
 * full 1v1 timeout for the final loser. Resolves with whether a game's
 * timeout now stands; a moderator's is left alone, and is not ours to name.
 */
async function applyEliminationSting(
  guild: Guild,
  userId: string,
  forfeit: boolean,
  isFinalLoser: boolean,
): Promise<boolean> {
  const member = await guild.members.fetch(userId).catch(() => null);
  if (!member) return false;
  const duration = isFinalLoser ? BASE_TIMEOUT : ELIMINATION_TIMEOUT_MS;
  const reason = isFinalLoser
    ? `Lost a deathroll royale (final loser, ${duration / 60000}min)`
    : forfeit
      ? "Forfeited a deathroll royale turn (1min)"
      : "Eliminated from a deathroll royale (1min)";
  const result = await tryTimeoutMember(member, duration, reason);
  if (!result.ok) {
    console.warn(`[royale] Could not time out ${userId}: ${result.error}`);
  }
  return result.ok;
}

async function finishRoyale(
  guild: Guild,
  post: PostMessage,
  state: RoyaleState,
  gameId: string,
  event: Extract<RoyaleRollEvent, { type: "winner" }>,
) {
  const { winnerId, finalLoserId, finalForfeit } = event;
  closeRoyale(gameId, state);
  const paid = await settleRoyale(gameId, state, winnerId);
  const stung = await applyEliminationSting(
    guild,
    finalLoserId,
    finalForfeit,
    true,
  );

  const placements = [
    winnerId,
    ...state.eliminated.map((e: RoyaleElimination) => e.userId).reverse(),
  ];
  const medals = ["👑", "🥈", "🥉"];
  const placementLines = placements
    .map((userId: string, index: number) => {
      const medal = medals[index] ?? "💀";
      return `-# ${medal} ${index + 1}. ${playerMention(userId)}`;
    })
    .join("\n");

  let content = formatRoyaleGame({ ...state, currentTurn: winnerId }, null);
  // Strip the "it's your turn" tail — the game is over.
  content = content.substring(0, content.lastIndexOf("\nCurrent number:"));
  content += `\n\n💀 ${playerMention(finalLoserId)} ${finalForfeit ? "forfeited" : "rolled **0**"}${stung ? ` and has been timed out for ${BASE_TIMEOUT_MINUTES} minutes` : ""}!\n`;
  if (stung) {
    content += `-# 💰 Feeling generous? /gold ransom can buy them out early.\n`;
  }
  content += `🏆 **${playerMention(winnerId)} WINS THE ROYALE** and takes the pot: **${formatGold(computeRoyalePot(state.wager, state.players.length))}**!\n`;
  content += await describePayout(state.guildId, winnerId, paid);
  content += `\n**Final Standings:**\n${placementLines}`;

  await post({ content, allowedMentions: { users: [winnerId] } });
}

async function describePayout(
  guildId: string,
  winnerId: string,
  paid: boolean,
) {
  if (!paid) return "-# The pot could not be paid yet.\n";
  const wallet = await fetchWallet(guildId, winnerId).catch(() => null);
  return wallet ? `-# New balance: ${formatGold(wallet.balance)}\n` : "";
}
