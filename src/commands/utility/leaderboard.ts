import { SlashCommandBuilder } from "discord.js";
import type {
  ChatInputCommandInteraction,
  SlashCommandChannelOption,
} from "discord.js";
import {
  getMongoDb,
  addTimePeriodOptions,
  resolvePeriod,
  buildLeaderboardEmbed,
} from "./commandUtils.ts";
import { COUNTED_MESSAGES } from "#root/constants/QueryFilters.ts";
import { scopeStatsToEveryone } from "#root/services/discord/ChannelVisibility.ts";
import {
  countByAuthor,
  summariseAuthors,
} from "#root/services/discord/MessageStats.ts";
import type { AuthorCount } from "#root/services/discord/MessageStats.ts";

export default {
  data: addTimePeriodOptions(
    new SlashCommandBuilder()
      .setName("leaderboard")
      .setDescription("Shows message leaderboard for a specified time period"),
  ).addChannelOption((option: SlashCommandChannelOption) =>
    option
      .setName("channel")
      .setDescription("Channel to check (default: all public channels)")
      .setRequired(false),
  ),

  async execute(interaction: ChatInputCommandInteraction) {
    const db = getMongoDb();
    const messagesCollection = db.collection("Messages");

    await interaction.deferReply();

    const channel = interaction.options.getChannel("channel");
    const now = new Date();
    const { startDate, unixStartDate, label } = resolvePeriod(interaction, {
      days: 7,
      label: "Last 7 days (default)",
    });

    const scope = scopeStatsToEveryone(interaction.guild, channel?.id);
    if (!scope.allowed) {
      await interaction.editReply({ content: scope.error });
      return;
    }

    const { people, totalMessages, averagePerPerson } = summariseAuthors(
      await countByAuthor(messagesCollection, {
        ...COUNTED_MESSAGES,
        createdTimestamp: { $gte: unixStartDate },
        guildId: interaction.guildId,
        ...scope.filter,
      }),
    );

    const description = `**Time Period:** ${label}\n**Channel:** ${channel ? channel.toString() : "All public channels"}\n**Total Messages:** ${totalMessages}`;

    const embed = buildLeaderboardEmbed({
      title: "📊 Message Leaderboard",
      color: 0x00ae86,
      description,
      entries: people,
      topN: 10,
      topHeader: "Top Contributors",
      formatLine: (user: AuthorCount, index: number, medal: string) =>
        `${medal} **${index + 1}.** ${user.username} - **${user.count}** ${user.count === 1 ? "message" : "messages"}`,
      footer: `From ${startDate.toLocaleDateString()} to ${now.toLocaleDateString()}`,
    });

    if (people.length === 0) {
      embed.addFields({
        name: "No Messages",
        value: "No messages found in the specified time period.",
      });
    } else {
      embed.addFields({
        name: "📈 Statistics",
        value: `**Active Users:** ${people.length}\n**Average Messages/User:** ${averagePerPerson.toFixed(1)}`,
      });
    }

    await interaction.editReply({ embeds: [embed] });
  },
};
