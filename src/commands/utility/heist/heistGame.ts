/**
 * Heist the Hoard — a cooperative raid on the wolf's gold.
 *
 * A crew of 2-6 stakes gold, then runs three shuffled stages (sneak
 * timing, lockpick roll, riddle) with the crew taking turns on point.
 * 3/3 steals 25% of the hoard, 2/3 steals 10% (stakes returned both
 * ways); 1/3 forfeits the stakes to the wolf; 0/3 forfeits AND the wolf
 * mauls the crew (1min timeouts).
 *
 * All judging is local and deterministic (heistMath) — the money path
 * is never decided by an LLM. Every gold movement is closed-loop with
 * the wolf's hoard.
 */

import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
import type {
  ButtonInteraction,
  ChatInputCommandInteraction,
  Collection,
  Guild,
  GuildTextBasedChannel,
  Message,
} from "discord.js";
import { shuffleArray, tryTimeoutMember } from "../commandUtils.ts";
import {
  postInChannel,
  replyPrivately,
  updateClicked,
} from "../deathroll/posting.ts";
import type { Stake } from "../gold/goldEscrow.ts";
import { formatGold } from "../gold/goldMath.ts";
import { ensureWolfWallet } from "../gold/luposAgentGold.ts";
import {
  HEIST_BIG_SCORE_PCT,
  HEIST_COOLDOWN_MS,
  HEIST_DEFAULT_BUYIN,
  HEIST_LOBBY_LIFETIME_MS,
  HEIST_MAX_BUYIN,
  HEIST_MAX_CREW,
  HEIST_MIN_BUYIN,
  HEIST_MIN_CREW,
  HEIST_MIN_HOARD,
  HEIST_SMALL_SCORE_PCT,
  LOCKPICK_THRESHOLD,
  MAULED_TIMEOUT_MS,
  RIDDLE_MAX_GUESSES,
  RIDDLE_TIME_MS,
  SNEAK_MAX_DELAY_MS,
  SNEAK_MIN_DELAY_MS,
  STAGE_IDLE_MS,
  computeHeistLoot,
  computeHeistOutcome,
  judgeSneakClick,
  matchesRiddleAnswer,
  rollStageOrder,
} from "./heistMath.ts";
import type { HeistOutcome, HeistStageKind } from "./heistMath.ts";
import { drawRiddle } from "./riddles.ts";
import {
  getHeistCooldownRemaining,
  persistHeistSnapshot,
  refundHeist,
  returnCrewStake,
  settleHeist,
  takeCrewStake,
} from "./heistPersistence.ts";
import type { HeistPayout } from "./heistPersistence.ts";

/** The end reason of a collector this module stopped itself. */
const STOPPED = "manually stopped";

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

const STAGE_LABELS: Record<HeistStageKind, string> = {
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

function stageHeader(state: HeistState, stageIndex: number) {
  const kind = state.stageOrder[stageIndex];
  return (
    `🏦 **HEIST — Stage ${stageIndex + 1}/3: ${STAGE_LABELS[kind].toUpperCase()}** ${STAGE_EMOJI[kind]}\n` +
    `${formatStageProgress(state)}\n\n`
  );
}

// ─── Live Registry ────────────────────────────────────────────────────

/** One heist per guild at a time (plus the DB cooldown between them). */
const activeGuildHeists = new Map<string, string>();

function releaseGuild(heistId: string, guildId: string) {
  if (activeGuildHeists.get(guildId) === heistId) {
    activeGuildHeists.delete(guildId);
  }
}

/** Ends a heist that did not take place: every stake goes back. */
async function voidHeist(heistId: string, state: HeistState, cause: string) {
  state.phase = "done";
  const refunded = await refundHeist(heistId, state, cause);
  releaseGuild(heistId, state.guildId);
  return refunded;
}

/** "refunded", or the truth when the refund still has to go through. */
function refundWord(refunded: boolean) {
  return refunded ? "refunded" : "on their way back";
}

// ─── Command Handler ──────────────────────────────────────────────────

export async function executeHeist(interaction: ChatInputCommandInteraction) {
  const guildId = interaction.guild!.id;
  await interaction.deferReply();

  if (activeGuildHeists.has(guildId)) {
    return interaction.editReply({
      content: "🏦 A heist is already underway — one crew at a time!",
    });
  }
  // The guild is taken before anything is looked up, so a second /heist
  // meanwhile cannot open another lobby.
  const heistId = `${interaction.channelId}_${interaction.id}`;
  activeGuildHeists.set(guildId, heistId);
  try {
    const refusal = await openLobby(interaction, heistId);
    if (!refusal) return;
    releaseGuild(heistId, guildId);
    return interaction.editReply({ content: refusal });
  } catch (error: unknown) {
    releaseGuild(heistId, guildId);
    throw error;
  }
}

/** Why the hoard cannot be hit now, or what it holds when it can. */
async function scoutHoard(guildId: string, wolfId: string) {
  const cooldownRemaining = await getHeistCooldownRemaining(guildId);
  if (cooldownRemaining > 0) {
    const readyAtUnix = Math.floor((Date.now() + cooldownRemaining) / 1000);
    return {
      refusal: `🐺 The wolf is on high alert after the last job. The hoard can be hit again <t:${readyAtUnix}:R>.`,
    };
  }
  const wolfWallet = await ensureWolfWallet(guildId, wolfId);
  const hoardBalance = wolfWallet?.balance ?? 0;
  if (hoardBalance < HEIST_MIN_HOARD) {
    return {
      refusal: `🏦 The hoard holds only ${formatGold(hoardBalance)} — not worth the risk. Come back when the wolf is richer (${formatGold(HEIST_MIN_HOARD)}+).`,
    };
  }
  return { hoardBalance };
}

/** Takes the host's stake and posts the lobby, or returns why it cannot. */
async function openLobby(
  interaction: ChatInputCommandInteraction,
  heistId: string,
): Promise<string | null> {
  const guild = interaction.guild!;
  const buyin = Math.min(
    HEIST_MAX_BUYIN,
    Math.max(
      HEIST_MIN_BUYIN,
      interaction.options.getInteger("buyin") || HEIST_DEFAULT_BUYIN,
    ),
  );
  const scouted = await scoutHoard(guild.id, interaction.client.user!.id);
  if (scouted.refusal !== undefined) return scouted.refusal;
  const { hoardBalance } = scouted;

  const hostMember = await guild.members
    .fetch(interaction.user.id)
    .catch(() => null);
  const host = {
    userId: interaction.user.id,
    stakeKey: interaction.id,
    username: interaction.user.username,
    displayName: hostMember?.displayName ?? interaction.user.username,
  };
  const state = createHeistState({
    guildId: guild.id,
    channelId: interaction.channelId,
    host,
    buyin,
    now: Date.now(),
  });
  const stake = await takeCrewStake(state, host, heistId);
  if (!stake.ok) {
    return stake.error === "insufficient"
      ? `🏦 You need ${formatGold(buyin)} to bankroll this job! Check /gold balance.`
      : "🏦 Couldn't take your stake — try again.";
  }

  try {
    const expiresAtUnix = Math.floor(
      (Date.now() + HEIST_LOBBY_LIFETIME_MS) / 1000,
    );
    const reply = await interaction.editReply({
      content: formatHeistLobby(state, hoardBalance, expiresAtUnix),
      components: buildLobbyRow(interaction.id, buyin),
    });
    state.currentMessageId = reply.id;
    void persistHeistSnapshot(heistId, state);
    createLobbyCollector(reply, {
      heistId,
      state,
      render: () => formatHeistLobby(state, hoardBalance, expiresAtUnix),
    });
  } catch (error: unknown) {
    // Nobody can join a lobby that was not posted.
    await voidHeist(heistId, state, "lobby not posted");
    throw error;
  }
  return null;
}

function buildLobbyRow(interactionId: string, buyin: number) {
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`heist_join_${interactionId}`)
        .setLabel(`Join the crew (${buyin}g stake)`)
        .setStyle(ButtonStyle.Danger)
        .setEmoji("🥷"),
      new ButtonBuilder()
        .setCustomId(`heist_leave_${interactionId}`)
        .setLabel("Back out")
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`heist_start_${interactionId}`)
        .setLabel("Start the job")
        .setStyle(ButtonStyle.Success)
        .setEmoji("🏦"),
      new ButtonBuilder()
        .setCustomId(`heist_cancel_${interactionId}`)
        .setLabel("Call it off")
        .setStyle(ButtonStyle.Secondary)
        .setEmoji("❌"),
    ),
  ];
}

// ─── Lobby Collector ──────────────────────────────────────────────────

interface HeistLobby {
  heistId: string;
  state: HeistState;
  /** The lobby message for the crew as it is now. */
  render: () => string;
}

function createLobbyCollector(message: Message, lobby: HeistLobby) {
  const { heistId, state } = lobby;
  const collector = message.createMessageComponentCollector({
    time: HEIST_LOBBY_LIFETIME_MS,
  });
  const close = () => collector.stop(STOPPED);

  collector.on("collect", async (bi: ButtonInteraction) => {
    try {
      if (state.phase !== "lobby") {
        await replyPrivately(bi, "🏦 The job already started!");
      } else if (bi.customId.startsWith("heist_join_")) {
        await handleJoin(bi, lobby, close);
      } else if (bi.customId.startsWith("heist_leave_")) {
        await handleLeave(bi, lobby);
      } else if (bi.customId.startsWith("heist_start_")) {
        await handleStart(bi, lobby, close);
      } else if (bi.customId.startsWith("heist_cancel_")) {
        await handleCancel(bi, lobby, close);
      }
    } catch (error: unknown) {
      console.error("Error in heist lobby collector:", error);
    }
  });

  collector.on(
    "end",
    async (_c: Collection<string, ButtonInteraction>, reason: string) => {
      if (reason === STOPPED || state.phase !== "lobby") return;
      const lost = reason !== "time";
      const refunded = await voidHeist(
        heistId,
        state,
        lost ? `lobby lost (${reason})` : "lobby expired",
      );
      if (lost) {
        await postInChannel(message.channel, {
          content: `🏦 <@${state.hostId}>'s heist was called off — stakes ${refundWord(refunded)}.`,
          allowedMentions: { users: [] },
        });
        return;
      }
      await message
        .edit({
          content: `🏦 The heist crew never assembled — stakes ${refundWord(refunded)}. The wolf sleeps on, hoard intact.`,
          components: [],
        })
        .catch(() => {});
    },
  );
}

async function handleJoin(
  bi: ButtonInteraction,
  lobby: HeistLobby,
  close: () => void,
) {
  const { heistId, state, render } = lobby;
  const userId = bi.user.id;
  if (state.crew.some((m: HeistCrewMember) => m.userId === userId)) {
    return replyPrivately(bi, "🥷 You're already on the crew!");
  }
  if (state.joining.has(userId)) {
    return replyPrivately(bi, "🥷 You're already being let in!");
  }
  if (state.crew.length + state.joining.size >= HEIST_MAX_CREW) {
    return replyPrivately(bi, "🏦 The crew is full!");
  }

  const member = {
    userId,
    stakeKey: bi.id,
    username: bi.user.username,
    displayName:
      (bi.member as { displayName?: string } | null)?.displayName ??
      bi.user.username,
  };
  state.joining.add(userId);
  const stake = await takeCrewStake(state, member, heistId);
  state.joining.delete(userId);
  if (!stake.ok) {
    return replyPrivately(
      bi,
      stake.error === "insufficient"
        ? `🏦 You need ${formatGold(state.buyin)} to buy in! Check /gold balance.`
        : "🏦 Couldn't take your stake — try again.",
    );
  }
  // The job may have started or been called off while the stake was taken.
  if ((state.phase as HeistPhase) !== "lobby") {
    const refunded = await returnCrewStake(
      state,
      member,
      heistId,
      "lobby closed",
    );
    return replyPrivately(
      bi,
      `🏦 The crew left without you! Your stake ${refunded ? "was refunded" : "is on its way back"}.`,
    );
  }

  state.crew.push(member);
  void persistHeistSnapshot(heistId, state);
  if (state.crew.length >= HEIST_MAX_CREW) {
    close();
    return runHeist(bi, heistId, state);
  }
  await updateClicked(bi, { content: render() });
}

async function handleLeave(bi: ButtonInteraction, lobby: HeistLobby) {
  const { heistId, state, render } = lobby;
  const userId = bi.user.id;
  if (userId === state.hostId) {
    return replyPrivately(
      bi,
      "🏦 You're running this job — use Call it off instead.",
    );
  }
  const index = state.crew.findIndex(
    (m: HeistCrewMember) => m.userId === userId,
  );
  if (index === -1) return replyPrivately(bi, "🥷 You're not on this crew!");

  const [left] = state.crew.splice(index, 1);
  void persistHeistSnapshot(heistId, state);
  await returnCrewStake(state, left, heistId, "left the crew");
  // The job may have started or been called off while the stake went back.
  if (state.phase !== "lobby") {
    await bi.deferUpdate().catch(() => {});
    return;
  }
  await updateClicked(bi, { content: render() });
}

async function handleStart(
  bi: ButtonInteraction,
  { heistId, state }: HeistLobby,
  close: () => void,
) {
  if (bi.user.id !== state.hostId) {
    return replyPrivately(bi, "🏦 Only the host can start the job!");
  }
  if (state.crew.length < HEIST_MIN_CREW) {
    return replyPrivately(
      bi,
      `🏦 You need at least ${HEIST_MIN_CREW} crew for this job!`,
    );
  }
  close();
  await runHeist(bi, heistId, state);
}

async function handleCancel(
  bi: ButtonInteraction,
  { heistId, state }: HeistLobby,
  close: () => void,
) {
  if (bi.user.id !== state.hostId) {
    return replyPrivately(bi, "🏦 Only the host can call it off!");
  }
  close();
  const refunded = await voidHeist(heistId, state, "called off");
  await updateClicked(bi, {
    content: `🏦 <@${state.hostId}> called off the heist. Stakes ${refundWord(refunded)} — the wolf sleeps on.`,
    components: [],
  });
}

// ─── Stage Runners ────────────────────────────────────────────────────

const STAGE_RUNNERS = {
  sneak: runSneakStage,
  lock: runLockStage,
  riddle: runRiddleStage,
};

/** Locks the crew at once, then runs the stages and the finale. */
async function runHeist(
  bi: ButtonInteraction,
  heistId: string,
  state: HeistState,
) {
  startHeist(state, Date.now());
  void persistHeistSnapshot(heistId, state);
  const channel = bi.channel as GuildTextBasedChannel;

  try {
    await bi.deferUpdate().catch(() => {});
    await bi.message.delete().catch(() => {});

    for (const [stageIndex, kind] of state.stageOrder.entries()) {
      const pointId = pointForStage(state, stageIndex);
      const result = await STAGE_RUNNERS[kind](
        channel,
        heistId,
        state,
        stageIndex,
        pointId,
      );
      state.stageResults.push({ kind, pointId, ...result });
      void persistHeistSnapshot(heistId, state);
    }
  } catch (error: unknown) {
    // A broken heist must never eat the crew's gold — void and refund.
    console.error("Error running heist:", error);
    const refunded = await voidHeist(heistId, state, "stage broken off");
    await postInChannel(channel, {
      content: `🏦 Something went wrong mid-heist — the job is voided and all stakes are ${refundWord(refunded)}.`,
    });
    return;
  }
  await finishHeist(bi.guild!, channel, heistId, state);
}

interface StageOutcome {
  success: boolean;
  detail: string;
  /** What the stage's message says about it. */
  note: string;
}

/** The part of a collector a stage uses, whatever it collects. */
interface StageCollector<Item> {
  stop(reason?: string): void;
  on(event: "collect", listener: (item: Item) => void): unknown;
  on(
    event: "end",
    listener: (collected: unknown, reason: string) => void,
  ): unknown;
}

/**
 * Plays one stage until `judge` returns an outcome or time runs out. Only
 * running out of time is the crew's failure: a stage whose message or
 * channel was taken away rejects, which voids the heist.
 */
function playStage<Item>(stage: {
  message: Message;
  collector: StageCollector<Item>;
  judge: (item: Item) => Promise<StageOutcome | null>;
  timeUp: StageOutcome;
}): Promise<{ success: boolean; detail: string }> {
  const { message, collector, judge, timeUp } = stage;
  const content = message.content;
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = async ({ success, detail, note }: StageOutcome) => {
      if (settled) return;
      settled = true;
      collector.stop(STOPPED);
      await message
        .edit({ content: `${content}\n\n${note}`, components: [] })
        .catch(() => {});
      resolve({ success, detail });
    };

    collector.on("collect", async (item: Item) => {
      try {
        const outcome = await judge(item);
        if (outcome) await settle(outcome);
      } catch (error: unknown) {
        console.error("Error in heist stage:", error);
      }
    });
    collector.on("end", (_collected: unknown, reason: string) => {
      if (settled || reason === STOPPED) return;
      if (reason === "time") void settle(timeUp);
      else reject(new Error(`stage ended by ${reason}`));
    });
  });
}

function buildStageButton(
  customId: string,
  label: string,
  style: ButtonStyle,
  emoji: string,
) {
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(customId)
        .setLabel(label)
        .setStyle(style)
        .setEmoji(emoji),
    ),
  ];
}

/** Posts a stage, pinging only the crew member on point. */
async function postStage(
  channel: GuildTextBasedChannel,
  heistId: string,
  state: HeistState,
  pointId: string,
  content: string,
  components?: ReturnType<typeof buildStageButton>,
) {
  const message = await channel.send({
    content,
    components,
    allowedMentions: { users: [pointId] },
  });
  state.currentMessageId = message.id;
  void persistHeistSnapshot(heistId, state);
  return message;
}

async function runSneakStage(
  channel: GuildTextBasedChannel,
  heistId: string,
  state: HeistState,
  stageIndex: number,
  pointId: string,
): Promise<{ success: boolean; detail: string }> {
  const customId = `heist_sneak_${heistId}`;
  const message = await postStage(
    channel,
    heistId,
    state,
    pointId,
    stageHeader(state, stageIndex) +
      `🐺 The wolf stirs in his sleep...\n` +
      `<@${pointId}>, you're on point. **Wait for his eye to close, then MOVE.** Click too early and he sees you.`,
    buildStageButton(customId, "HOLD...", ButtonStyle.Secondary, "👁️"),
  );

  let goSignalAt: number | null = null;
  const delay =
    SNEAK_MIN_DELAY_MS +
    Math.floor(Math.random() * (SNEAK_MAX_DELAY_MS - SNEAK_MIN_DELAY_MS));
  const flipTimer = setTimeout(() => {
    goSignalAt = Date.now();
    message
      .edit({
        components: buildStageButton(
          customId,
          "GO! GO! GO!",
          ButtonStyle.Success,
          "💨",
        ),
      })
      .catch(() => {});
  }, delay);

  const judge = async (bi: ButtonInteraction): Promise<StageOutcome | null> => {
    if (bi.user.id !== pointId) {
      await replyPrivately(
        bi,
        "🤫 You're not on point — don't blow this for the crew!",
      );
      return null;
    }
    const verdict = judgeSneakClick(Date.now(), goSignalAt ?? Infinity);
    clearTimeout(flipTimer);
    await bi.deferUpdate().catch(() => {});
    if (verdict === "too_early") {
      return {
        success: false,
        detail: "moved too early",
        note: `👁️ <@${pointId}> moved while the eye was still open — **SPOTTED!**`,
      };
    }
    return verdict === "success"
      ? {
          success: true,
          detail: "slipped past",
          note: `💨 <@${pointId}> slips past the sleeping wolf — **clean!**`,
        }
      : {
          success: false,
          detail: "froze too long",
          note: `🐺 <@${pointId}> hesitated and the moment passed — **SPOTTED!**`,
        };
  };

  return playStage({
    message,
    collector: message.createMessageComponentCollector({ time: STAGE_IDLE_MS }),
    judge,
    timeUp: {
      success: false,
      detail: "froze completely",
      note: `🐺 <@${pointId}> never moved. Frozen in fear — **SPOTTED!**`,
    },
  }).finally(() => clearTimeout(flipTimer));
}

async function runLockStage(
  channel: GuildTextBasedChannel,
  heistId: string,
  state: HeistState,
  stageIndex: number,
  pointId: string,
): Promise<{ success: boolean; detail: string }> {
  const message = await postStage(
    channel,
    heistId,
    state,
    pointId,
    stageHeader(state, stageIndex) +
      `🔓 The vault's lock glints in the dark.\n` +
      `<@${pointId}>, you're on point: pick it! Roll **${LOCKPICK_THRESHOLD} or higher** (0-100).`,
    buildStageButton(
      `heist_lock_${heistId}`,
      `Pick the lock (need ${LOCKPICK_THRESHOLD}+)`,
      ButtonStyle.Primary,
      "🔓",
    ),
  );

  const judge = async (bi: ButtonInteraction): Promise<StageOutcome | null> => {
    if (bi.user.id !== pointId) {
      await replyPrivately(bi, "🔓 Not your lock — hands off!");
      return null;
    }
    const roll = Math.floor(Math.random() * 101);
    await bi.deferUpdate().catch(() => {});
    return roll >= LOCKPICK_THRESHOLD
      ? {
          success: true,
          detail: `rolled ${roll}`,
          note: `🔓 <@${pointId}> rolls **${roll}** — the lock clicks open! **Clean!**`,
        }
      : {
          success: false,
          detail: `rolled ${roll}`,
          note: `🔒 <@${pointId}> rolls **${roll}** — the pick snaps in the lock. **Jammed!**`,
        };
  };

  return playStage({
    message,
    collector: message.createMessageComponentCollector({ time: STAGE_IDLE_MS }),
    judge,
    timeUp: {
      success: false,
      detail: "never tried",
      note: `🔒 <@${pointId}> stared at the lock until the moment passed. **Jammed!**`,
    },
  });
}

async function runRiddleStage(
  channel: GuildTextBasedChannel,
  heistId: string,
  state: HeistState,
  stageIndex: number,
  pointId: string,
): Promise<{ success: boolean; detail: string }> {
  const { riddle, answers } = drawRiddle();
  const crewIds = new Set(state.crew.map((m: HeistCrewMember) => m.userId));
  const expiresAtUnix = Math.floor((Date.now() + RIDDLE_TIME_MS) / 1000);
  const message = await postStage(
    channel,
    heistId,
    state,
    pointId,
    stageHeader(state, stageIndex) +
      `🧩 A voice rumbles from the sleeping wolf — he riddles even in dreams:\n` +
      `> *${riddle}*\n\n` +
      `<@${pointId}> leads, but **anyone on the crew** may answer in chat. ` +
      `${RIDDLE_MAX_GUESSES} guesses between you — expires <t:${expiresAtUnix}:R>.`,
  );

  let guesses = 0;
  const judge = async (guess: Message): Promise<StageOutcome | null> => {
    guesses++;
    const guessNumber = guesses;
    if (matchesRiddleAnswer(guess.content, answers)) {
      await guess.react("✅").catch(() => {});
      return {
        success: true,
        detail: `answered in ${guessNumber} guess${guessNumber !== 1 ? "es" : ""}`,
        note: `🧩 <@${guess.author.id}> answers **${answers[0]}** — the dream-wolf nods. **Clean!**`,
      };
    }
    await guess.react("❌").catch(() => {});
    if (guessNumber < RIDDLE_MAX_GUESSES) return null;
    return {
      success: false,
      detail: "out of guesses",
      note: `🧩 Out of guesses! The answer was **${answers[0]}**. The wolf growls in his sleep — **ALARM!**`,
    };
  };

  return playStage({
    message,
    collector: channel.createMessageCollector({
      time: RIDDLE_TIME_MS,
      filter: (m: Message) => crewIds.has(m.author.id) && !m.author.bot,
    }),
    judge,
    timeUp: {
      success: false,
      detail: "time expired",
      note: `🧩 Time's up! The answer was **${answers[0]}**. The wolf growls in his sleep — **ALARM!**`,
    },
  });
}

// ─── Finale ───────────────────────────────────────────────────────────

/** Said instead of figures while Mongo has not taken the settlement yet. */
const SETTLEMENT_PENDING = "-# 🪙 The gold is still changing hands.";

function describeScore(
  state: HeistState,
  outcome: HeistOutcome,
  payout: HeistPayout | null,
) {
  if (payout?.loot === 0) {
    return `🏦 The vault was somehow empty — stakes returned, nothing gained.`;
  }
  const haul = payout ? ` with **${formatGold(payout.loot)}**` : "";
  const score =
    outcome.tier === "master"
      ? `🏆 **MASTER HEIST!** The vault swings open and the crew makes off${haul} — a quarter of the hoard!\n`
      : `💰 **SMASH AND GRAB!** It got messy, but the crew escapes${haul}!\n`;
  if (!payout) return score + SETTLEMENT_PENDING;
  const shareLines = state.crew.map(
    ({ userId }, index) =>
      `-# 💰 <@${userId}> takes ${formatGold(payout.shares[index])}`,
  );
  return (
    `${score}${shareLines.join("\n")}\n` +
    `Stakes returned. The hoard is down to **${formatGold(payout.hoardBalance)}**. Somewhere, a wolf howls.`
  );
}

function describeBust(
  state: HeistState,
  outcome: HeistOutcome,
  payout: HeistPayout | null,
) {
  const forfeited = formatGold(state.buyin * state.crew.length);
  const bust = outcome.mauled
    ? `🩸 **MAULED.** The wolf was awake the whole time. He takes the crew's stakes (**${forfeited}**) and a minute of their dignity.\n` +
      `-# 💰 Anyone can /gold ransom them out. The wolf finds this funny.\n`
    : `🚨 **BUSTED!** One slip too many — the crew scatters empty-handed and the wolf keeps the stakes (**${forfeited}**).\n`;
  return payout
    ? `${bust}The hoard swells to **${formatGold(payout.hoardBalance)}**.`
    : bust + SETTLEMENT_PENDING;
}

async function maulCrew(guild: Guild, state: HeistState) {
  for (const { userId } of state.crew) {
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member) continue;
    await tryTimeoutMember(
      member,
      MAULED_TIMEOUT_MS,
      "Mauled by the wolf guarding his hoard (failed heist)",
    );
  }
}

async function finishHeist(
  guild: Guild,
  channel: GuildTextBasedChannel,
  heistId: string,
  state: HeistState,
) {
  state.phase = "done";
  const successes = successCount(state);
  const outcome = computeHeistOutcome(successes);
  const wolfId = guild.client.user!.id;
  const payout = await settleHeist(heistId, state, outcome, wolfId);
  releaseGuild(heistId, state.guildId);
  if (outcome.mauled) await maulCrew(guild, state);

  const recap = state.stageResults
    .map(
      (r: HeistStageResult) =>
        `-# ${r.success ? "✅" : "❌"} ${STAGE_LABELS[r.kind]} — <@${r.pointId}> ${r.detail}`,
    )
    .join("\n");
  const describe = outcome.stakesReturned ? describeScore : describeBust;
  await postInChannel(channel, {
    content: `🏦 **HEIST COMPLETE — ${successes}/3**\n${recap}\n\n${describe(state, outcome, payout)}`,
  });
}
