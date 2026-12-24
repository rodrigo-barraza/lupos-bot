import { SlashCommandBuilder, AttachmentBuilder } from "discord.js";
import type {
  ChatInputCommandInteraction,
  SlashCommandUserOption,
} from "discord.js";
import {
  getMongoDb,
  addTimePeriodOptions,
  resolvePeriod,
  tryRenderHtmlToPng,
} from "./commandUtils.ts";
import { COUNTED_MESSAGES } from "#root/constants/QueryFilters.ts";
import { scopeStatsToEveryone } from "#root/services/discord/ChannelVisibility.ts";
import { WordCounter } from "#root/utilities/WordCounter.ts";
import type { WordFrequency } from "#root/utilities/WordCounter.ts";

const WIDTH = 1200;
const HEIGHT = 800;
const SMALLEST_WORD = 16;
const LARGEST_WORD = 100;

/** Fewer different words than this are named in text, not drawn. */
const MIN_PICTURE_WORDS = 10;

// The font the container has (Dockerfile: fonts-liberation), then the ones
// of the same widths elsewhere. Words are measured and drawn with it, or
// they would overlap.
const FONT = "'Liberation Sans', Arial, sans-serif";
/** The scripts that font has letters for; others would be drawn as boxes. */
const DRAWABLE =
  /^[\p{sc=Latin}\p{sc=Greek}\p{sc=Cyrillic}\p{sc=Hebrew}\p{M}0-9'-]+$/u;

export default {
  data: addTimePeriodOptions(
    new SlashCommandBuilder()
      .setName("wordcloud")
      .setDescription("Generate a word cloud of most common words for a member")
      .addUserOption((option: SlashCommandUserOption) =>
        option
          .setName("user")
          .setDescription("The user to generate word cloud for")
          .setRequired(true),
      ),
  ),

  async execute(interaction: ChatInputCommandInteraction) {
    const db = getMongoDb();
    const messagesCollection = db.collection("Messages");

    await interaction.deferReply();

    const user = interaction.options.getUser("user");
    const limit = 150;

    const { startDate, unixStartDate } = resolvePeriod(interaction);
    const endDate = new Date();

    const formattedStartDate = startDate.toLocaleDateString("en-US", {
      month: "long",
      day: "numeric",
      year: "numeric",
    });
    const formattedEndDate = endDate.toLocaleDateString("en-US", {
      month: "long",
      day: "numeric",
      year: "numeric",
    });

    const scope = scopeStatsToEveryone(interaction.guild);
    if (!scope.allowed) {
      await interaction.editReply({ content: scope.error });
      return;
    }

    // Streamed, text only: a member's whole history in memory at once can
    // be more than the bot has.
    const messages = messagesCollection.find(
      {
        ...COUNTED_MESSAGES,
        guildId: interaction.guildId,
        "author.id": user!.id,
        createdTimestamp: { $gte: unixStartDate },
        ...scope.filter,
      },
      { projection: { _id: 0, content: 1 } },
    );
    const counter = new WordCounter(interaction.client.user.id);
    for await (const message of messages) counter.add(message.content);

    const words = counter.top(limit);
    if (words.length === 0) {
      await interaction.editReply({
        content: `No words found for ${user!.username} in the specified time period.`,
      });
      return;
    }

    const drawable = words.filter((word) => DRAWABLE.test(word.text));
    const picture =
      drawable.length < MIN_PICTURE_WORDS
        ? null
        : await tryRenderHtmlToPng(generateWordCloudHTML(sizeWords(drawable)), {
            width: WIDTH,
            height: HEIGHT,
            drawnSelector: "#wordcloud text",
          });

    const summary = `**Word Cloud for <@${user!.id}>**\nBased on ${counter.messages.toLocaleString("en-US")} ${counter.messages === 1 ? "message" : "messages"} from ${formattedStartDate} to ${formattedEndDate}`;
    if (!picture) {
      await interaction.editReply({
        content: `${summary}\n${listWords(words)}`,
      });
      return;
    }

    const attachment = new AttachmentBuilder(picture, {
      name: `wordcloud-${user!.username}.png`,
    });
    await interaction.editReply({ content: summary, files: [attachment] });
  },
};

/** The most used words as a line of text, for when there is no picture. */
function listWords(words: WordFrequency[]): string {
  return words
    .filter((word) => word.text.length <= 40)
    .slice(0, 20)
    .map((word) => `${word.text} ×${word.value}`)
    .join(", ");
}

/**
 * A font size per word, by the logarithm of its count. Words that were all
 * used equally often share one middle size, smaller the more there are, so
 * that they still fit: d3-cloud leaves out what does not.
 */
export function sizeWords(
  words: WordFrequency[],
): (WordFrequency & { size: number })[] {
  const counts = words.map((word) => word.value);
  const least = Math.log(Math.min(...counts));
  const range = Math.log(Math.max(...counts)) - least;
  if (range === 0) {
    const letters = words.reduce((sum, word) => sum + word.text.length, 0);
    const fitting = Math.sqrt((WIDTH * HEIGHT * 0.4) / (letters * 0.6));
    const size = Math.min((SMALLEST_WORD + LARGEST_WORD) / 2, fitting);
    return words.map((word) => ({ ...word, size }));
  }
  return words.map((word) => ({
    ...word,
    size:
      SMALLEST_WORD +
      ((LARGEST_WORD - SMALLEST_WORD) * (Math.log(word.value) - least)) / range,
  }));
}

// Generate HTML with word cloud using d3-cloud
function generateWordCloudHTML(words: ReturnType<typeof sizeWords>) {
  const wordsJson = JSON.stringify(words);

  return `
<!DOCTYPE html>
<html>
<head>
    <meta charset="UTF-8">
    <style>
        body {
            margin: 0;
            padding: 0;
            background: #191919ff;
            font-family: Arial, sans-serif;
        }
        #wordcloud {
            width: ${WIDTH}px;
            height: ${HEIGHT}px;
        }
    </style>
</head>
<body>
    <div id="wordcloud"></div>
    <script src="https://d3js.org/d3.v7.min.js"></script>
    <script src="https://cdn.jsdelivr.net/npm/d3-cloud@1.2.5/build/d3.layout.cloud.min.js"></script>
    <script>
        const words = ${wordsJson};
        const width = ${WIDTH};
        const height = ${HEIGHT};
        const font = ${JSON.stringify(FONT)};
        const colors = ['#5865F2', '#57F287', '#FEE75C', '#EB459E', '#ED4245', '#3BA55C', '#FFA500', '#1ABC9C', '#9B59B6', '#3498DB'];

        const layout = d3.layout.cloud()
            .size([width, height])
            .words(words)
            .padding(6)
            .rotate(() => (Math.random() * 20) - 10)
            .font(font)
            .fontWeight('bold')
            .fontSize(d => d.size)
            .random(() => 0.5)
            .on('end', draw);

        layout.start();

        function draw(words) {
            d3.select('#wordcloud').append('svg')
                .attr('width', width)
                .attr('height', height)
                .append('g')
                .attr('transform', 'translate(' + width/2 + ',' + height/2 + ')')
                .selectAll('text')
                .data(words)
                .enter().append('text')
                .style('font-size', d => d.size + 'px')
                .style('font-family', font)
                .style('font-weight', 'bold')
                .style('fill', (d, i) => colors[i % colors.length])
                .attr('text-anchor', 'middle')
                .attr('transform', d => 'translate(' + [d.x, d.y] + ')rotate(' + d.rotate + ')')
                .text(d => d.text);
        }
    </script>
</body>
</html>
    `;
}
