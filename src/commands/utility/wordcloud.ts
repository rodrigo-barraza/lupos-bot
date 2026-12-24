import {
  SlashCommandBuilder,
  AttachmentBuilder,
  EmbedBuilder,
} from "discord.js";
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
import { WOLF_PURPLE } from "#root/constants.ts";
import { SURFACE } from "./statsPicture.ts";
import { COUNTED_MESSAGES } from "#root/constants/QueryFilters.ts";
import { fetchMember } from "#root/services/discord/AgentActionGuards.ts";
import { scopeStatsToEveryone } from "#root/services/discord/ChannelVisibility.ts";
import {
  countMessages,
  formatSince,
} from "#root/services/discord/MessageStats.ts";
import { WordCounter } from "#root/utilities/WordCounter.ts";
import type { WordFrequency } from "#root/utilities/WordCounter.ts";

const WIDTH = 1200;
const HEIGHT = 780;
// Discord shows it a third as wide: 42 is 14 px there.
const SMALLEST_WORD = 42;
const LARGEST_WORD = 180;
/** At least this large, or words used more would not stand out. */
const LEAST_LARGEST_WORD = 66;
/** In multiples of its font size: as wide as fits the picture that large. */
const WIDEST_WORD = (WIDTH * 0.85) / LEAST_LARGEST_WORD;
/** Few enough to be read at a glance, and to be drawn large. */
const DRAWN_WORDS = 40;
/** How much of the picture the words may cover, or some would not fit. */
const COVERED = 0.62;

/** Fewer different words than this are named in text, not drawn. */
const MIN_PICTURE_WORDS = 10;

// The fonts the container has (Dockerfile: fonts-liberation, and fonts-noto
// for the scripts it lacks), then the ones of the same widths elsewhere.
// Words are measured and drawn with them, or they would overlap.
const FONT =
  "'Liberation Sans', 'Noto Sans', 'Noto Sans CJK JP', Arial, sans-serif";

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
    const { startDate, unixStartDate } = resolvePeriod(interaction);

    const scope = await scopeStatsToEveryone(interaction);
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

    const words = counter.top(DRAWN_WORDS);
    if (words.length === 0) {
      await interaction.editReply({
        content: `No words found for ${user!.username} in the specified time period.`,
      });
      return;
    }

    const picture =
      words.length < MIN_PICTURE_WORDS
        ? null
        : await tryRenderHtmlToPng(generateWordCloudHTML(sizeWords(words)), {
            width: WIDTH,
            height: HEIGHT,
            drawnSelector: "#wordcloud text",
          });

    const member = await fetchMember(interaction.guild!, user!.id);
    const name = member?.displayName ?? user!.displayName;
    const imageName = "wordcloud.png";
    const embed = new EmbedBuilder()
      .setColor(WOLF_PURPLE)
      .setTitle(`What ${name} talks about`)
      .setDescription(picture ? topWords(words) : listWords(words))
      .setImage(picture && `attachment://${imageName}`)
      .setFooter({
        text: `${countMessages(counter.messages)} · all public channels · ${formatSince(startDate)}`,
      });
    await interaction.editReply({
      embeds: [embed],
      files: picture
        ? [new AttachmentBuilder(picture, { name: imageName })]
        : [],
    });
  },
};

/** The five most used words with their counts, above the picture. */
function topWords(words: WordFrequency[]): string {
  return words
    .slice(0, 5)
    .map(
      ({ text, value }) =>
        `**${text.slice(0, 40)}** ${value.toLocaleString("en-US")}`,
    )
    .join(" · ");
}

/** The most used words as a line of text, for when there is no picture. */
function listWords(words: WordFrequency[]): string {
  return words
    .filter((word) => word.text.length <= 40)
    .slice(0, 20)
    .map((word) => `${word.text} ×${word.value}`)
    .join(", ");
}

/** About how wide a word is drawn, in multiples of its font size. */
function widthOf(text: string): number {
  return [...text].reduce(
    // The letters of Chinese, Japanese and Korean fill a square.
    (sum, letter) => sum + (letter > "\u1100" ? 1 : 0.6),
    0,
  );
}

/** A word cut short where it could not be drawn both whole and large. */
function shortened(text: string): string {
  if (widthOf(text) <= WIDEST_WORD) return text;
  const letters = [...text];
  while (widthOf(letters.join("")) > WIDEST_WORD - 1) letters.pop();
  return `${letters.join("")}…`;
}

/** Every word at its size, when the largest is drawn as large as this. */
function sizeUpTo(largest: number, words: WordFrequency[]) {
  const roots = words.map(({ value }) => Math.sqrt(value));
  const least = Math.min(...roots);
  const range = Math.max(...roots) - least;
  return words.map((word, index) => {
    const share = range === 0 ? 0.5 : (roots[index] - least) / range;
    // A long word has less room to grow in, and still grows with its count.
    const top = Math.min(largest, (WIDTH * 0.85) / widthOf(word.text));
    const size = SMALLEST_WORD + (top - SMALLEST_WORD) * share;
    return { ...word, size };
  });
}

/**
 * A font size per word, by the square root of its count: the area of a word
 * says how often it was used. Words used equally often share one middle
 * size. d3-cloud leaves out what does not fit, so where the words would fill
 * the picture the large ones give way first, then the least used go.
 */
function fitted(words: WordFrequency[]): (WordFrequency & { size: number })[] {
  const isEven = new Set(words.map(({ value }) => value)).size === 1;
  const floor = isEven ? SMALLEST_WORD : LEAST_LARGEST_WORD;
  for (let largest = LARGEST_WORD; largest >= floor; largest -= 2) {
    const sized = sizeUpTo(largest, words);
    const area = sized.reduce(
      (sum, { text, size }) => sum + widthOf(text) * size * size,
      0,
    );
    if (area <= WIDTH * HEIGHT * COVERED) return sized;
  }
  return fitted(words.slice(0, -1));
}

/** The words as they are drawn: shortened, sized, and only those that fit. */
export function sizeWords(words: WordFrequency[]) {
  return fitted(words.map((word) => ({ ...word, text: shortened(word.text) })));
}

// Generate HTML with word cloud using d3-cloud
export function generateWordCloudHTML(words: ReturnType<typeof sizeWords>) {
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
            background: ${SURFACE};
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
        // The five most used words brightest, then the next fifteen.
        const colorOf = (rank) => rank < 5 ? '#cce3fd' : rank < 20 ? '#8cc0f7' : '#5aa2ee';
        const ranked = words.map((word, rank) => ({ ...word, rank }));

        const layout = d3.layout.cloud()
            .size([width, height])
            .words(ranked)
            .padding(7)
            .rotate(0)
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
                .style('fill', d => colorOf(d.rank))
                .attr('text-anchor', 'middle')
                .attr('transform', d => 'translate(' + [d.x, d.y] + ')rotate(' + d.rotate + ')')
                .text(d => d.text);
        }
    </script>
</body>
</html>
    `;
}
