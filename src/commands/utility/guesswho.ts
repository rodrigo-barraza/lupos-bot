import { getDiscordMessageUrl } from "#root/utilities/discord-format.ts";
import { SlashCommandBuilder } from "discord.js";
import type {
  ChatInputCommandInteraction,
  Guild,
  SlashCommandIntegerOption,
} from "discord.js";
import {
  getMongoDb,
  addTimePeriodOptions,
  resolvePeriod,
  shuffleArray,
} from "./commandUtils.ts";
import { computeVisibleChannels } from "#root/services/discord/ChannelVisibility.ts";
import { clipped } from "#root/services/discord/ReplyChunks.ts";
import { pickDecoys, pickMessage } from "./guesswho/archive.ts";
import type { Decoy, RoundSearch } from "./guesswho/archive.ts";
import { playRound } from "./guesswhoRound.ts";
import type { GuessOption } from "./guesswhoRound.ts";

/** The channels and threads whose messages may be repeated in public. */
function publicChannelIds(guild: Guild): string[] {
  const { channelIds, threadIds } = computeVisibleChannels(guild, null);
  return [...channelIds, ...threadIds];
}

/** Everyone's name in the server; the archived username for who has left. */
async function readDisplayNames(
  guild: Guild,
  author: { id: string; username: string },
  decoyUsers: Decoy[],
): Promise<Map<string, string>> {
  const allUserIds = [author.id, ...decoyUsers.map((u) => String(u._id))];
  const memberPromises = allUserIds.map(async (userId: string) => {
    try {
      const member = await guild.members.fetch(userId);
      return { userId, displayName: member.displayName };
    } catch {
      const user =
        userId === author.id
          ? { username: author.username }
          : decoyUsers.find((u) => u._id === userId);
      return { userId, displayName: user?.username ?? userId };
    }
  });

  const memberData = await Promise.all(memberPromises);
  return new Map(memberData.map((m) => [m.userId, m.displayName]));
}

/** The names to choose from, shuffled: the author's and the decoys'. */
async function buildOptions(
  guild: Guild,
  author: { id: string; username: string },
  decoyUsers: Decoy[],
): Promise<GuessOption[]> {
  const userDisplayNames = await readDisplayNames(guild, author, decoyUsers);
  const allOptions: GuessOption[] = [
    {
      userId: author.id,
      displayName: userDisplayNames.get(author.id) ?? "Unknown",
      isCorrect: true,
    },
    ...decoyUsers.map((u) => ({
      userId: String(u._id),
      displayName: userDisplayNames.get(String(u._id)) ?? "",
      isCorrect: false,
    })),
  ];
  shuffleArray(allOptions);
  return allOptions;
}

export default {
  data: addTimePeriodOptions(
    new SlashCommandBuilder()
      .setName("guesswho")
      .setDescription("Guess the user from an anonymous message quote"),
  ).addIntegerOption((option: SlashCommandIntegerOption) =>
    option
      .setName("min_length")
      .setDescription("Minimum message length (default: 20)")
      .setRequired(false)
      .setMinValue(5)
      .setMaxValue(500),
  ),

  guildOnly: true,

  async execute(interaction: ChatInputCommandInteraction) {
    const db = getMongoDb();
    const messagesCollection = db.collection("Messages");

    await interaction.deferReply();

    // The quote comes from the channel the game is played in, and only when
    // @everyone can read it; the names to choose from follow the same rule.
    const { channelId } = interaction;
    const publicChannels = publicChannelIds(interaction.guild!);
    if (!publicChannels.includes(channelId)) {
      return interaction.editReply({
        content: "❓ Play this in a channel everyone here can read!",
      });
    }
    const minLength = interaction.options.getInteger("min_length") || 20;

    const { unixStartDate, label: periodLabel } = resolvePeriod(interaction);

    const search: RoundSearch = {
      messages: messagesCollection,
      guildId: interaction.guildId,
      channelId,
      unixStartDate,
      nowTimestamp: Date.now(),
      invokerId: interaction.user.id,
    };

    const message = await pickMessage(search, minLength);
    if (!message) {
      await interaction.editReply({
        content:
          "No suitable messages found in the specified time period. Try adjusting your parameters!",
      });
      return;
    }

    // Create message link
    const messageLink = getDiscordMessageUrl(
      message.guildId,
      message.channelId,
      message.id,
    );

    const decoyUsers = await pickDecoys(
      search,
      message.author.id,
      publicChannels,
    );
    if (!decoyUsers) {
      await interaction.editReply({
        content:
          "Not enough active users found for a proper game. Try a longer time period!",
      });
      return;
    }

    const allOptions = await buildOptions(
      interaction.guild!,
      message.author,
      decoyUsers,
    );

    // Truncate message if too long
    const displayContent = clipped(message.content, 500);

    await playRound(
      interaction,
      {
        content: displayContent,
        createdTimestamp: message.createdTimestamp,
        link: messageLink,
        periodLabel,
      },
      allOptions,
    );
  },
};
