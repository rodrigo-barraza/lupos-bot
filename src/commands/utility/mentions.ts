import {
  SlashCommandBuilder,
  EmbedBuilder,
  ChatInputCommandInteraction,
} from "discord.js";
import {
  getMongoDb,
  addTimePeriodOptions,
  resolvePeriod,
  getMedal,
} from "./commandUtils.ts";
import { COUNTED_MESSAGES } from "#root/constants/QueryFilters.ts";
import { scopeStatsToEveryone } from "#root/services/discord/ChannelVisibility.ts";
import { countMentioners } from "#root/services/discord/MessageStats.ts";

export default {
  data: addTimePeriodOptions(
    new SlashCommandBuilder()
      .setName("mentions")
      .setDescription("Shows top 5 users who have mentioned a specific user")
      .addUserOption((option) =>
        option
          .setName("user")
          .setDescription("User to check mentions for")
          .setRequired(true),
      ),
  ).addChannelOption((option) =>
    option
      .setName("channel")
      .setDescription("Channel to check (default: all public channels)")
      .setRequired(false),
  ),

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const db = getMongoDb();
    const messagesCollection = db.collection("Messages");

    await interaction.deferReply();

    // Get parameters
    const targetUser = interaction.options.getUser("user", true);
    const channel = interaction.options.getChannel("channel");

    const now = new Date();
    const { startDate, unixStartDate, label } = resolvePeriod(interaction);

    const scope = scopeStatsToEveryone(interaction.guild, channel?.id);
    if (!scope.allowed) {
      await interaction.editReply({ content: scope.error });
      return;
    }

    const { mentioners, totalMentions, averagePerMentioner } =
      await countMentioners(
        messagesCollection,
        {
          ...COUNTED_MESSAGES,
          createdTimestamp: { $gte: unixStartDate },
          guildId: interaction.guildId,
          ...scope.filter,
        },
        targetUser.id,
      );

    const description = `**User:** ${targetUser.toString()}\n**Time Period:** ${label}\n**Channel:** ${channel ? channel.toString() : "All public channels"}\n**Total Mentions:** ${totalMentions}\n*A reply that pings them counts as a mention.*\n\n`;

    // Create embed
    const embed = new EmbedBuilder()
      .setTitle(`💬 Mention Leaderboard`)
      .setDescription(description)
      .setColor(0x5865f2)
      .setTimestamp()
      .setFooter({
        text: `From ${startDate.toLocaleDateString()} to ${now.toLocaleDateString()}`,
      });

    // Set thumbnail to target user's avatar
    if (targetUser.avatar) {
      embed.setThumbnail(targetUser.displayAvatarURL());
    }

    // Add leaderboard fields
    if (mentioners.length === 0) {
      embed.addFields({
        name: "No Mentions",
        value: `No one has mentioned ${targetUser.username} in the specified time period.`,
      });
    } else {
      const leaderboardText = mentioners
        .slice(0, 5)
        .map((user, index) => {
          const medal = getMedal(index);
          const percentage = ((user.count / totalMentions) * 100).toFixed(1);
          return `${medal} **${index + 1}.** ${user.username} - **${user.count}** ${user.count === 1 ? "mention" : "mentions"} (${percentage}%)`;
        })
        .join("\n");

      embed.addFields({
        name: "Top Mentioners",
        value: leaderboardText,
      });

      embed.addFields({
        name: "📈 Statistics",
        value: `**Unique Mentioners:** ${mentioners.length}\n**Average Mentions per User:** ${averagePerMentioner.toFixed(1)}`,
      });
    }

    await interaction.editReply({ embeds: [embed] });
  },
};
