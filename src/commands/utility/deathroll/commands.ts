/**
 * Slash-command handlers for /deathroll, /deathrollstats, and
 * /deathrollleaderboard. Thin orchestration over the repository,
 * render, and gameState modules.
 */

import { EmbedBuilder, PermissionFlagsBits } from "discord.js";
import type {
  ChatInputCommandInteraction,
  GuildMember,
  User,
} from "discord.js";
import config from "#root/config.ts";
import { serverAvatarOf, truncateAtLineBoundary } from "../commandUtils.ts";
import {
  BASE_TIMEOUT_MINUTES,
  PLACEMENT_GAMES,
  UNRANKED_DISPLAY,
  formatStatsString,
  formatStreak,
} from "./mmr.ts";
import {
  fetchLeaderboard,
  fetchSinglePlayerStats,
  fetchTopRivals,
} from "./repository.ts";
import { takeStake } from "../gold/goldEscrow.ts";
import { HOUSE_RAKE, computeWagerPot, formatGold } from "../gold/goldMath.ts";
import { userInfoFromMember } from "../gold/goldRepository.ts";
import type { RankedPlayer } from "./repository.ts";
import { buildEngageDeclineRow } from "./render.ts";
import { createEngageCollector, createGame, voidGame } from "./gameState.ts";
import type { GameState } from "./types.ts";

/** Why this challenge cannot be made, or null when it can. */
async function refuseChallenge(
  interaction: ChatInputCommandInteraction,
  targetUser: User | null,
): Promise<string | null> {
  const guild = interaction.guild!;
  if (!guild.members.me?.permissions.has(PermissionFlagsBits.ModerateMembers)) {
    return "🎲 I don't have permission to timeout members!";
  }
  const member = interaction.member as GuildMember;
  if (!member || !member.moderatable) {
    return "🎲 You can't be timed out (you have higher permissions), so you can't play deathroll!";
  }
  if (!targetUser) return null;
  if (targetUser.id === interaction.user.id) {
    return "🎲 You can't challenge yourself!";
  }
  if (targetUser.bot) return "🎲 You can't challenge a bot!";
  const targetMember = await guild.members
    .fetch(targetUser.id)
    .catch(() => null);
  if (!targetMember) return "🎲 That user is not in this server!";
  return targetMember.moderatable
    ? null
    : "🎲 That user can't be timed out (they have higher permissions)!";
}

/** Posts the challenge with its accept and decline buttons. */
async function postChallenge(
  interaction: ChatInputCommandInteraction,
  targetUser: User | null,
  { startingNumber, wager }: { startingNumber: number; wager: number },
) {
  const guild = interaction.guild!;
  const userId = interaction.user.id;
  const initiatorStats = await fetchSinglePlayerStats(guild.id, userId);
  const targetStats = targetUser
    ? await fetchSinglePlayerStats(guild.id, targetUser.id)
    : null;
  const targetMember = targetUser
    ? await guild.members.fetch(targetUser.id).catch(() => null)
    : null;

  const wagerSuffix = wager > 0 ? ` · ${wager}g wager` : "";
  const buttonLabel = targetMember
    ? `Accept Deathroll ${targetMember.displayName} (0-${startingNumber})${wagerSuffix}`
    : `Accept Deathroll (0-${startingNumber})${wagerSuffix}`;

  const initiatorRecord = formatStatsString(initiatorStats || {});
  let content = `🎲 <@${userId}>${initiatorRecord} has started a deathroll from **${startingNumber}**!\n`;
  if (wager > 0) {
    content += `💰 Both players stake **${formatGold(wager)}** — winner takes **${formatGold(computeWagerPot(wager, 2))}** (${Math.round(HOUSE_RAKE * 100)}% house rake).\n`;
  }
  content += `🪙 A coin decides who rolls first.\n\n`;

  if (targetUser) {
    const targetRecord = formatStatsString(targetStats || {});
    content +=
      `<@${targetUser.id}>${targetRecord}, you have been challenged!\n` +
      `Click the button below to accept or decline! The loser gets timed out for ${BASE_TIMEOUT_MINUTES} minutes.`;
  } else {
    content += `Click the button below to engage! The loser gets timed out for ${BASE_TIMEOUT_MINUTES} minutes.`;
  }

  return interaction.editReply({
    content,
    components: buildEngageDeclineRow(interaction.id, buttonLabel),
    allowedMentions: { users: targetUser ? [targetUser.id] : [] },
  });
}

/**
 * /deathroll command handler
 */
export async function executeDeathroll(
  interaction: ChatInputCommandInteraction,
) {
  const userId = interaction.user.id;
  const now = Date.now();
  const startingNumber = interaction.options.getInteger("number") || 100;
  const wager = interaction.options.getInteger("wager") || 0;
  const targetUser = interaction.options.getUser("opponent");

  await interaction.deferReply();

  const refusal = await refuseChallenge(interaction, targetUser);
  if (refusal) return interaction.editReply({ content: refusal });

  const guildId = interaction.guild!.id;
  const gameId = `${interaction.channelId}_${interaction.id}`;
  const stake = { userId, stakeKey: interaction.id };

  // The initiator's wager is held up front; it's refunded on
  // decline/expiry and paid out (minus rake) when a result is saved.
  if (wager > 0) {
    const debit = await takeStake(
      guildId,
      { ...stake, amount: wager },
      "deathroll_wager",
      "deathroll_refund",
      {
        userInfo: userInfoFromMember(
          interaction.member as GuildMember,
          interaction.user,
        ),
        meta: { gameId },
      },
    );
    if (!debit.ok) {
      return interaction.editReply({
        content:
          debit.error === "insufficient"
            ? `🎲 You don't have ${formatGold(wager)} to wager! Check /gold balance.`
            : "🎲 Couldn't take your wager — please try again.",
      });
    }
  }

  const game: GameState = {
    initiator: userId,
    initiatorName: interaction.user.username,
    opponent: null,
    opponentName: null,
    targetUserId: targetUser ? targetUser.id : null,
    currentNumber: startingNumber,
    currentTurn: null,
    messageId: "",
    channelId: interaction.channelId,
    startingNumber,
    rolls: [],
    startedAt: now,
    currentMessageId: null,
    timeoutMultiplier: 1,
    wager,
    stakes: wager > 0 ? [stake] : [],
  };
  try {
    const reply = await postChallenge(interaction, targetUser, {
      startingNumber,
      wager,
    });
    game.messageId = reply.id;
    game.currentMessageId = reply.id;
    createGame(gameId, guildId, game, "pending");
    createEngageCollector(reply, gameId, interaction);
  } catch (error: unknown) {
    // Nobody can accept a challenge that was not posted.
    await voidGame(gameId, guildId, game, "challenge not posted");
    throw error;
  }
}

/**
 * /deathrollstats command handler
 */
export async function executeDeathrollStats(
  interaction: ChatInputCommandInteraction,
) {
  const targetUser = interaction.options.getUser("user") || interaction.user;
  const guildId = interaction.guildId;

  await interaction.deferReply();

  if (!guildId) {
    return interaction.editReply({
      content: "🎲 This command can only be used in a server!",
    });
  }

  try {
    const profile = await fetchSinglePlayerStats(guildId, targetUser.id);

    const embed = new EmbedBuilder()
      .setTitle(`🎲 Deathroll Stats · Season ${config.DEATHROLL_SEASON}`)
      .setColor(0xe74c3c)
      .setThumbnail(serverAvatarOf(interaction, targetUser))
      .setTimestamp();

    if (!profile || profile.totalGames === 0) {
      embed.setDescription(
        `<@${targetUser.id}> hasn't played any deathroll games yet!`,
      );
      return interaction.editReply({ embeds: [embed] });
    }

    const mostPlayed = await fetchTopRivals(guildId, targetUser.id, 3);

    let description = `<@${targetUser.id}>\n`;

    if (profile.isPlacement) {
      description += `## ${UNRANKED_DISPLAY.emoji} ${UNRANKED_DISPLAY.title}\n`;
      description += `**Placement:** ${profile.totalGames}/${PLACEMENT_GAMES} games\n\n`;
    } else {
      description += `## ${profile.rank.emoji} ${profile.rank.title}\n`;
      description += `**${profile.mmr}** MMR\n\n`;
    }

    description += `**Record:** ${profile.wins}W / ${profile.losses}L (${profile.winRate}%)\n`;
    description += `**Games Played:** ${profile.totalGames}\n`;

    const streakStr = formatStreak(profile.currentStreak);
    if (!profile.isPlacement) {
      description += `**Rank Confidence:** ${profile.confidence}%\n`;
    }
    description += `**Current Streak:** ${streakStr || "None"}\n`;
    description += `**Best Win Streak:** ${profile.bestStreak > 0 ? `🔥×${profile.bestStreak}` : "None"}\n`;

    if ((profile.multiplierGames || 0) > 0) {
      description += `**Double or Nothing:** ${profile.multiplierWins || 0}W / ${profile.multiplierLosses || 0}L\n`;
    }

    if (profile.lastPlayedAt) {
      description += `**Last Played:** <t:${Math.floor(profile.lastPlayedAt / 1000)}:R>\n`;
    }
    if (profile.createdAt) {
      description += `**First Game:** <t:${Math.floor(profile.createdAt / 1000)}:D>\n`;
    }

    embed.setDescription(description);

    if (mostPlayed.length > 0) {
      const rivalLines = (
        mostPlayed as unknown as {
          _id: string;
          name: string;
          games: number;
          winsAgainst: number;
        }[]
      ).map((opp, i) => {
        const lossesAgainst = opp.games - opp.winsAgainst;
        return `**${i + 1}.** <@${opp._id}> — ${opp.games} games (${opp.winsAgainst}W / ${lossesAgainst}L)`;
      });
      embed.addFields({ name: "⚔️ Top Rivals", value: rivalLines.join("\n") });
    }

    await interaction.editReply({ embeds: [embed] });
  } catch (error: unknown) {
    console.error("Error fetching deathroll stats:", error);
    await interaction.editReply({
      content:
        "An error occurred while fetching stats. Please try again later.",
    });
  }
}

/**
 * /deathrollleaderboard command handler
 */
export async function executeDeathrollLeaderboard(
  interaction: ChatInputCommandInteraction,
) {
  await interaction.deferReply();

  try {
    const { ranked, totalGamesPlayed } = await fetchLeaderboard(
      interaction.guildId!,
      0,
    );

    const embed = new EmbedBuilder()
      .setTitle(`🎲 Deathroll Leaderboard · Season ${config.DEATHROLL_SEASON}`)
      .setColor(0xe74c3c)
      .setTimestamp();

    if (!ranked || ranked.length === 0) {
      embed.setDescription("No deathroll games have been played yet!");
      return interaction.editReply({ embeds: [embed] });
    }

    // Separate ranked (completed placement) from unranked (still placing)
    const rankedPlayers = ranked.filter(
      (p: RankedPlayer) => !p.profile.isPlacement,
    );
    const unrankedPlayers = ranked.filter(
      (p: RankedPlayer) => p.profile.isPlacement,
    );

    // Top 10: ranked players only
    const topPlayers = rankedPlayers.slice(0, 10);

    // Bottom 10: ranked players from the bottom, then unranked below
    const bottomRanked =
      rankedPlayers.length > 10
        ? rankedPlayers.slice(Math.max(10, rankedPlayers.length - 10))
        : [];

    const formatRankedLine = (player: RankedPlayer, index: number) => {
      const profile = player.profile;
      const streak = formatStreak(profile.currentStreak);
      const lastPlayed = profile.lastPlayedAt
        ? `<t:${Math.floor(profile.lastPlayedAt / 1000)}:R>`
        : "Never";
      const don =
        (profile.multiplierGames ?? 0) > 0
          ? ` · 🎰 ${profile.multiplierWins}W/${profile.multiplierLosses}L`
          : "";

      return `**${index + 1}.** ${profile.rank.emoji} <@${player.userId}> — ${profile.mmr} MMR (${profile.confidence}%)\n-# ${profile.wins}W / ${profile.losses}L (${profile.winRate}%) · ${profile.totalGames} games${streak ? " · " + streak : ""}${don} · ${lastPlayed}`;
    };

    const formatUnrankedLine = (player: RankedPlayer) => {
      const profile = player.profile;
      const streak = formatStreak(profile.currentStreak);
      const lastPlayed = profile.lastPlayedAt
        ? `<t:${Math.floor(profile.lastPlayedAt / 1000)}:R>`
        : "Never";

      return `   ${UNRANKED_DISPLAY.emoji} <@${player.userId}> — **${profile.totalGames}/${PLACEMENT_GAMES}** placement games\n-# ${profile.wins}W / ${profile.losses}L${streak ? " · " + streak : ""} · ${lastPlayed}`;
    };

    const topLines = topPlayers.map((p: RankedPlayer, i: number) =>
      formatRankedLine(p, i),
    );

    let finalDescription = `**Ranked Players:** ${rankedPlayers.length}${unrankedPlayers.length > 0 ? ` · **Placing:** ${unrankedPlayers.length}` : ""} · **Total Games:** ${totalGamesPlayed}\nRanked by MMR.\n\n`;
    finalDescription += `**🏆 Top 10**\n` + topLines.join("\n");

    if (bottomRanked.length > 0) {
      const bottomLines = bottomRanked.map((p: RankedPlayer) => {
        const index = rankedPlayers.indexOf(p);
        return formatRankedLine(p, index);
      });
      finalDescription += `\n\n**💀 Bottom 10**\n` + bottomLines.join("\n");
    }

    if (unrankedPlayers.length > 0) {
      unrankedPlayers.sort(
        (a: RankedPlayer, b: RankedPlayer) =>
          b.profile.totalGames - a.profile.totalGames,
      );
      const unrankedLines = unrankedPlayers.map(formatUnrankedLine);
      finalDescription +=
        `\n\n**${UNRANKED_DISPLAY.emoji} Unranked (Placing)**\n` +
        unrankedLines.join("\n");
    }

    finalDescription += `\n\n-# 🔥×N Win streak · 💀×N Loss streak · 🎰 Double or Nothing`;

    // Cap at Discord's 4096-char embed description limit (API error 50035
    // on big guilds otherwise).
    embed.setDescription(truncateAtLineBoundary(finalDescription));

    await interaction.editReply({ embeds: [embed] });
  } catch (error: unknown) {
    console.error("Error fetching deathroll leaderboard:", error);
    await interaction.editReply({
      content:
        "An error occurred while fetching the deathroll leaderboard. Please try again later.",
    });
  }
}
