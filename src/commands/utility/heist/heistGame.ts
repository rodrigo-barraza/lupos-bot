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
  GuildMember,
  GuildTextBasedChannel,
  Message,
} from "discord.js";
import { STOPPED, tryTimeoutMember } from "../commandUtils.ts";
import {
  postInChannel,
  replyPrivately,
  updateClicked,
} from "../deathroll/posting.ts";
import { formatGold } from "../gold/goldMath.ts";
import { userInfoFromMember } from "../gold/goldRepository.ts";
import { ensureWolfWallet } from "../gold/luposAgentGold.ts";
import {
  HEIST_BUYIN,
  HEIST_LOBBY_LIFETIME_MS,
  HEIST_MAX_CREW,
  HEIST_MIN_CREW,
  HEIST_MIN_HOARD,
  MAULED_TIMEOUT_MS,
  computeHeistOutcome,
} from "./heistMath.ts";
import type { HeistOutcome } from "./heistMath.ts";
import {
  getHeistCooldownRemaining,
  persistHeistSnapshot,
  refundHeist,
  returnCrewStake,
  settleHeist,
  takeCrewStake,
} from "./heistPersistence.ts";
import type { HeistPayout } from "./heistPersistence.ts";
import {
  STAGE_LABELS,
  createHeistState,
  formatHeistLobby,
  pointForStage,
  startHeist,
  successCount,
} from "./heistState.ts";
import type {
  HeistCrewMember,
  HeistPhase,
  HeistStageResult,
  HeistState,
} from "./heistState.ts";
import { STAGE_RUNNERS } from "./heistStages.ts";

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
  const cooldownRemaining = await getHeistCooldownRemaining(guildId).catch(
    (error: unknown) => {
      console.error("[heist] Cooldown check failed:", error);
      return null;
    },
  );
  if (cooldownRemaining === null) {
    return {
      refusal:
        "🏦 I can't tell how long ago the hoard was last hit — try again in a bit.",
    };
  }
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
  const scouted = await scoutHoard(guild.id, interaction.client.user!.id);
  if (scouted.refusal !== undefined) return scouted.refusal;
  const { hoardBalance } = scouted;

  const hostMember = await guild.members
    .fetch(interaction.user.id)
    .catch(() => null);
  const host = {
    userId: interaction.user.id,
    stakeKey: interaction.id,
    ...userInfoFromMember(hostMember, interaction.user),
  };
  const state = createHeistState({
    guildId: guild.id,
    channelId: interaction.channelId,
    host,
    buyin: HEIST_BUYIN,
    now: Date.now(),
  });
  const stake = await takeCrewStake(state, host, heistId);
  if (!stake.ok) {
    return stake.error === "insufficient"
      ? `🏦 You need ${formatGold(HEIST_BUYIN)} to bankroll this job! Check /gold balance.`
      : "🏦 Couldn't take your stake — try again.";
  }

  try {
    const expiresAtUnix = Math.floor(
      (Date.now() + HEIST_LOBBY_LIFETIME_MS) / 1000,
    );
    const reply = await interaction.editReply({
      content: formatHeistLobby(state, hoardBalance, expiresAtUnix),
      components: buildLobbyRow(interaction.id, HEIST_BUYIN),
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
    ...userInfoFromMember(bi.member as GuildMember | null, bi.user),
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

// ─── Finale ───────────────────────────────────────────────────────────

/** Said instead of figures while Mongo has not taken the settlement. */
const SETTLEMENT_PENDING = "-# 🪙 The gold could not change hands yet.";

function describeScore(
  state: HeistState,
  outcome: HeistOutcome,
  payout: HeistPayout | null,
): string {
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

/** `mauled`: whom of the crew the wolf's timeout stands for. */
function describeBust(
  state: HeistState,
  outcome: HeistOutcome,
  payout: HeistPayout | null,
  mauled: string[],
) {
  const forfeited = formatGold(state.buyin * state.crew.length);
  const captives = mauled.map((userId) => `<@${userId}>`).join(", ");
  const bust = outcome.mauled
    ? `🩸 **MAULED.** The wolf was awake the whole time. He takes the crew's stakes (**${forfeited}**)${mauled.length === state.crew.length ? " and a minute of their dignity" : ""}.\n` +
      (captives
        ? `-# 💰 Anyone can /gold ransom ${captives} out. The wolf finds this funny.\n`
        : "")
    : `🚨 **BUSTED!** One slip too many — the crew scatters empty-handed and the wolf keeps the stakes (**${forfeited}**).\n`;
  return payout
    ? `${bust}The hoard swells to **${formatGold(payout.hoardBalance)}**.`
    : bust + SETTLEMENT_PENDING;
}

/** Times the crew out. Resolves with those the timeout now stands for. */
async function maulCrew(guild: Guild, state: HeistState): Promise<string[]> {
  const mauled: string[] = [];
  for (const { userId } of state.crew) {
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member) continue;
    const { ok } = await tryTimeoutMember(
      member,
      MAULED_TIMEOUT_MS,
      "Mauled by the wolf guarding his hoard (failed heist)",
    );
    if (ok) mauled.push(userId);
  }
  return mauled;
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
  // Until it is settled, only this process knows that the cooldown runs.
  const payout = await settleHeist(heistId, state, outcome, wolfId, () =>
    releaseGuild(heistId, state.guildId),
  );
  const mauled = outcome.mauled ? await maulCrew(guild, state) : [];

  const recap = state.stageResults
    .map(
      (r: HeistStageResult) =>
        `-# ${r.success ? "✅" : "❌"} ${STAGE_LABELS[r.kind]} — <@${r.pointId}> ${r.detail}`,
    )
    .join("\n");
  const describe = outcome.stakesReturned ? describeScore : describeBust;
  await postInChannel(channel, {
    content: `🏦 **HEIST COMPLETE — ${successes}/3**\n${recap}\n\n${describe(state, outcome, payout, mauled)}`,
  });
}
