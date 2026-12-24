import { EmbedBuilder, SlashCommandBuilder } from "discord.js";
import type {
  ChatInputCommandInteraction,
  SlashCommandIntegerOption,
  SlashCommandSubcommandBuilder,
  SlashCommandUserOption,
  User,
} from "discord.js";
import {
  buildLeaderboardEmbed,
  clearGameTimeoutRecord,
  isGameTimeout,
  isTimedOut,
} from "./commandUtils.ts";
import {
  claimDaily,
  fetchGoldLeaderboard,
  fetchLiveStreak,
  fetchWallet,
} from "./gold/goldRepository.ts";
import type {
  GoldLeaderboardEntry,
  UserInfo,
} from "./gold/goldRepository.ts";
import {
  moveGold,
  returnStakes,
  spendHold,
  takeStake,
} from "./gold/goldEscrow.ts";
import { settleGold } from "./gold/settlement.ts";
import {
  GOLD_COLOR,
  GOLD_EMOJI,
  RANSOM_GOLD_PER_MINUTE,
  computeRansomCost,
  computeStreakBonus,
  formatGold,
} from "./gold/goldMath.ts";
import ActivityGold from "./gold/activityGold.ts";

function callerInfo(interaction: ChatInputCommandInteraction): UserInfo {
  const member = interaction.member as { displayName?: string } | null;
  return {
    username: interaction.user.username,
    displayName: member?.displayName ?? interaction.user.username,
  };
}

async function executeBalance(interaction: ChatInputCommandInteraction) {
  const targetUser = interaction.options.getUser("user") || interaction.user;
  const [wallet, today] = await Promise.all([
    fetchWallet(interaction.guildId!, targetUser.id),
    ActivityGold.fetchTodayActivity(interaction.guildId!, targetUser.id),
  ]);

  const embed = new EmbedBuilder()
    .setTitle(`${GOLD_EMOJI} Gold Balance`)
    .setColor(GOLD_COLOR)
    .setThumbnail(targetUser.displayAvatarURL({ size: 128 }))
    .setTimestamp();

  if (!wallet) {
    embed.setDescription(
      `<@${targetUser.id}> doesn't have a gold pouch yet!\nJust chatting earns gold — or win a deathroll, guess right in /guesswho, or claim /gold daily.`,
    );
  } else {
    let description = `<@${targetUser.id}>\n## ${formatGold(wallet.balance)}\n`;
    description += `**Lifetime Earned:** ${formatGold(wallet.lifetimeEarned)}\n`;
    const streak = await fetchLiveStreak(interaction.guildId!, wallet);
    if (streak > 0) {
      description += `**Daily Streak:** 🔥×${streak} (best ×${wallet.bestDailyStreak})\n`;
    }
    if (wallet.lastDailyAt) {
      description += `**Last Daily:** <t:${Math.floor(wallet.lastDailyAt / 1000)}:R>\n`;
    }
    if (today.totalEarned > 0) {
      const parts: string[] = [];
      const chatTotal =
        today.totalEarned - today.reactionEarned - today.voiceEarned;
      if (chatTotal > 0) parts.push(`💬 ${chatTotal}g`);
      if (today.reactionEarned > 0) parts.push(`❤️ ${today.reactionEarned}g`);
      if (today.voiceEarned > 0) parts.push(`🎙️ ${today.voiceEarned}g`);
      description += `**Earned Today:** ${parts.join(" · ")}\n`;
    }
    embed.setDescription(description);
  }

  await interaction.editReply({ embeds: [embed] });
}

async function executeDaily(interaction: ChatInputCommandInteraction) {
  const result = await claimDaily(
    interaction.guildId!,
    interaction.user.id,
    callerInfo(interaction),
  );

  if (!result.claimed) {
    return interaction.editReply({
      content: `${GOLD_EMOJI} You already claimed your daily gold! Next claim <t:${Math.floor(result.nextClaimAt / 1000)}:R>.`,
    });
  }

  let content = `${GOLD_EMOJI} <@${interaction.user.id}> claimed **${formatGold(result.amount)}**!`;
  if (result.streak > 1) {
    content += ` 🔥 ${result.streak}-day streak (+${computeStreakBonus(result.streak)}g bonus)`;
  }
  if (result.streakRescuedByChat) {
    content += `\n-# 🐺 You forgot to claim, but chatting every day kept your streak alive.`;
  }
  content += `\n-# Balance: ${formatGold(result.balance)} · Next claim <t:${Math.floor(result.nextClaimAt / 1000)}:R>`;
  await interaction.editReply({ content });
}

async function executeGive(interaction: ChatInputCommandInteraction) {
  const targetUser = interaction.options.getUser("user", true);
  const amount = interaction.options.getInteger("amount", true);

  if (targetUser.id === interaction.user.id) {
    return interaction.editReply({
      content: `${GOLD_EMOJI} You can't give gold to yourself!`,
    });
  }
  // Lupos has a hoard and gladly accepts tribute; other bots don't.
  const isLupos = targetUser.id === interaction.client.user?.id;
  if (targetUser.bot && !isLupos) {
    return interaction.editReply({
      content: `${GOLD_EMOJI} Bots have no use for gold!`,
    });
  }

  const result = await moveGold(
    interaction.guildId!,
    { userId: interaction.user.id, userInfo: callerInfo(interaction) },
    "gift_sent",
    interaction.id,
    [
      {
        userId: targetUser.id,
        amount,
        reason: "gift_received",
        userInfo: {
          username: targetUser.username,
          displayName: targetUser.username,
        },
        meta: { from: interaction.user.id },
      },
    ],
    { to: targetUser.id },
  );

  if (!result.ok) {
    if (result.error === "insufficient") {
      const wallet = await fetchWallet(
        interaction.guildId!,
        interaction.user.id,
      );
      return interaction.editReply({
        content: `${GOLD_EMOJI} Not enough gold! You have ${formatGold(wallet?.balance ?? 0)}.`,
      });
    }
    return interaction.editReply({
      content: `${GOLD_EMOJI} Something went wrong with the transfer. Please try again.`,
    });
  }

  const onItsWay = result.delivered ? "" : " It will reach them shortly.";
  await interaction.editReply({
    content: isLupos
      ? `${GOLD_EMOJI} <@${interaction.user.id}> offered **${formatGold(amount)}** in tribute to the wolf. 🐺 It will be remembered.\n-# Your balance: ${formatGold(result.balance)}`
      : `${GOLD_EMOJI} <@${interaction.user.id}> gave **${formatGold(amount)}** to <@${targetUser.id}>!${onItsWay}\n-# Your balance: ${formatGold(result.balance)}`,
  });
}

/** The timeout a ransom would lift, or why there is none to lift. */
async function findRansomableTimeout(
  interaction: ChatInputCommandInteraction,
  targetUser: User,
) {
  if (targetUser.bot) {
    return { refusal: "Bots can't be timed out, let alone ransomed!" };
  }
  // Forced: a timeout lifted a moment ago may still be in the cache.
  const member = await interaction
    .guild!.members.fetch({ user: targetUser.id, force: true })
    .catch(() => null);
  if (!member) return { refusal: "That user is not in this server!" };

  const now = Date.now();
  if (!isTimedOut(member, now)) {
    return {
      refusal: `<@${targetUser.id}> isn't timed out — nothing to ransom!`,
    };
  }
  if (!(await isGameTimeout(member))) {
    return {
      refusal:
        "That timeout wasn't from a game — no amount of gold can buy out a moderator's justice!",
    };
  }
  return {
    member,
    remainingMs: member.communicationDisabledUntilTimestamp! - now,
  };
}

/** Members being ransomed right now: two payers must not both pay. */
const ransomsInProgress = new Set<string>();

async function executeRansom(interaction: ChatInputCommandInteraction) {
  const targetUser = interaction.options.getUser("user", true);
  const claim = `${interaction.guildId!}:${targetUser.id}`;
  if (ransomsInProgress.has(claim)) {
    return interaction.editReply({
      content: `${GOLD_EMOJI} Someone is already paying to free <@${targetUser.id}>!`,
    });
  }
  ransomsInProgress.add(claim);
  try {
    await payRansom(interaction, targetUser);
  } finally {
    ransomsInProgress.delete(claim);
  }
}

async function payRansom(
  interaction: ChatInputCommandInteraction,
  targetUser: User,
) {
  const guildId = interaction.guildId!;
  const payerId = interaction.user.id;
  const timeout = await findRansomableTimeout(interaction, targetUser);
  if (timeout.refusal !== undefined) {
    return interaction.editReply({
      content: `${GOLD_EMOJI} ${timeout.refusal}`,
    });
  }
  const { member, remainingMs } = timeout;
  const cost = computeRansomCost(remainingMs);
  const stake = { userId: payerId, stakeKey: interaction.id, amount: cost };

  const debit = await takeStake(guildId, stake, "ransom", "ransom_refund", {
    userInfo: callerInfo(interaction),
    meta: { freed: targetUser.id, remainingMs },
  });
  if (!debit.ok) {
    if (debit.error === "insufficient") {
      const wallet = await fetchWallet(guildId, payerId);
      return interaction.editReply({
        content: `${GOLD_EMOJI} Freeing <@${targetUser.id}> costs **${formatGold(cost)}** (${RANSOM_GOLD_PER_MINUTE}g/min) — you only have ${formatGold(wallet?.balance ?? 0)}!`,
      });
    }
    return interaction.editReply({
      content: `${GOLD_EMOJI} Something went wrong — the ransom wasn't paid. Please try again.`,
    });
  }

  try {
    await member.timeout(
      null,
      `Ransomed out of a game timeout by ${interaction.user.username} for ${cost}g`,
    );
  } catch (error: unknown) {
    console.error("[gold] Failed to lift ransomed timeout:", error);
    const refunded = await settleGold(`failed ransom ${interaction.id}`, () =>
      returnStakes(guildId, [stake], cost, "ransom_refund", {
        gameId: interaction.id,
        refundFailedRansomOf: targetUser.id,
      }),
    );
    return interaction.editReply({
      content: `${GOLD_EMOJI} I couldn't lift the timeout (permissions?) — your gold ${refunded ? "was refunded" : "is on its way back to you"}.`,
    });
  }

  await settleGold(`ransom ${interaction.id}`, async () => {
    const spent = await spendHold(guildId, payerId, interaction.id, 0, "ransom");
    if (!spent.ok) throw new Error("ransom not closed");
  });
  clearGameTimeoutRecord(guildId, targetUser.id);

  const minutes = Math.ceil(remainingMs / 60_000);
  await interaction.editReply({
    content:
      `${GOLD_EMOJI} <@${payerId}> paid **${formatGold(cost)}** to ransom <@${targetUser.id}> out of their timeout ` +
      `(${minutes} minute${minutes !== 1 ? "s" : ""} remaining)! The gold burns in the house's forge. 🔥\n` +
      `-# Balance: ${formatGold(debit.balance)}`,
  });
}

async function executeLeaderboard(interaction: ChatInputCommandInteraction) {
  const { entries, totalWallets } = await fetchGoldLeaderboard(
    interaction.guildId!,
    15,
  );

  if (entries.length === 0) {
    return interaction.editReply({
      content: `${GOLD_EMOJI} No one has any gold yet! Claim /gold daily to get started.`,
    });
  }

  const embed = buildLeaderboardEmbed<GoldLeaderboardEntry>({
    title: `${GOLD_EMOJI} Gold Leaderboard`,
    color: GOLD_COLOR,
    description: `**Gold Pouches:** ${totalWallets}\nRanked by current balance.`,
    entries,
    formatLine: (entry: GoldLeaderboardEntry, index: number, medal: string) => {
      const streak = entry.dailyStreak > 0 ? ` · 🔥×${entry.dailyStreak}` : "";
      return `${medal} **${index + 1}.** <@${entry.userId}> — **${formatGold(entry.balance)}**\n-# Lifetime: ${formatGold(entry.lifetimeEarned)}${streak}`;
    },
    footer:
      "Earn gold by chatting, deathrolls, royales, guesswho, and daily claims",
  });

  await interaction.editReply({ embeds: [embed] });
}

export default {
  data: new SlashCommandBuilder()
    .setName("gold")
    .setDescription(
      "Server gold economy - earn, claim, gift, and flex your gold",
    )
    .addSubcommand((sub: SlashCommandSubcommandBuilder) =>
      sub
        .setName("balance")
        .setDescription("Check a gold balance")
        .addUserOption((option: SlashCommandUserOption) =>
          option
            .setName("user")
            .setDescription("Whose balance to check (default: you)")
            .setRequired(false),
        ),
    )
    .addSubcommand((sub: SlashCommandSubcommandBuilder) =>
      sub.setName("daily").setDescription("Claim your daily gold reward"),
    )
    .addSubcommand((sub: SlashCommandSubcommandBuilder) =>
      sub
        .setName("give")
        .setDescription("Give some of your gold to another member")
        .addUserOption((option: SlashCommandUserOption) =>
          option
            .setName("user")
            .setDescription("Who to give gold to")
            .setRequired(true),
        )
        .addIntegerOption((option: SlashCommandIntegerOption) =>
          option
            .setName("amount")
            .setDescription("How much gold to give")
            .setMinValue(1)
            .setMaxValue(100000)
            .setRequired(true),
        ),
    )
    .addSubcommand((sub: SlashCommandSubcommandBuilder) =>
      sub
        .setName("ransom")
        .setDescription(
          `Pay gold to free someone from a game timeout (${RANSOM_GOLD_PER_MINUTE}g per remaining minute)`,
        )
        .addUserOption((option: SlashCommandUserOption) =>
          option
            .setName("user")
            .setDescription("The timed-out member to free")
            .setRequired(true),
        ),
    )
    .addSubcommand((sub: SlashCommandSubcommandBuilder) =>
      sub
        .setName("leaderboard")
        .setDescription("See the richest members of the server"),
    ),

  guildOnly: true,

  async execute(interaction: ChatInputCommandInteraction) {
    await interaction.deferReply();
    const subcommand = interaction.options.getSubcommand();
    switch (subcommand) {
      case "balance":
        return executeBalance(interaction);
      case "daily":
        return executeDaily(interaction);
      case "give":
        return executeGive(interaction);
      case "ransom":
        return executeRansom(interaction);
      case "leaderboard":
        return executeLeaderboard(interaction);
    }
  },
};
