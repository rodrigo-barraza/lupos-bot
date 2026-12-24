import {
  SlashCommandBuilder,
  AttachmentBuilder,
  EmbedBuilder,
  ChatInputCommandInteraction,
} from "discord.js";
import {
  getMongoDb,
  addTimePeriodOptions,
  resolvePeriod,
  tryRenderHtmlToPng,
} from "./commandUtils.ts";
import { COUNTED_MESSAGES } from "#root/constants/QueryFilters.ts";
import { fetchMember } from "#root/services/discord/AgentActionGuards.ts";
import { scopeStatsToEveryone } from "#root/services/discord/ChannelVisibility.ts";
import {
  DAYS,
  averagedHours,
  countMessages,
  formatTimeBlock,
  readActivity,
  summariseActivity,
} from "#root/services/discord/MessageStats.ts";

type ActivitySummary = ReturnType<typeof summariseActivity>;

export default {
  data: addTimePeriodOptions(
    new SlashCommandBuilder()
      .setName("heatmap")
      .setDescription("Shows activity heatmap by day/hour for a user")
      .addUserOption((option) =>
        option
          .setName("user")
          .setDescription("User to analyze (default: you)")
          .setRequired(false),
      )
      .addChannelOption((option) =>
        option
          .setName("channel")
          .setDescription("Channel to check (default: all public channels)")
          .setRequired(false),
      ),
  ),

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const db = getMongoDb();
    const messagesCollection = db.collection("Messages");

    await interaction.deferReply();

    // Get parameters
    const user = interaction.options.getUser("user") || interaction.user;
    const channel = interaction.options.getChannel("channel");

    const now = new Date();
    const period = resolvePeriod(interaction);

    const scope = await scopeStatsToEveryone(interaction, channel?.id);
    if (!scope.allowed) {
      await interaction.editReply({ content: scope.error });
      return;
    }

    const cells = await readActivity(messagesCollection, {
      ...COUNTED_MESSAGES,
      createdTimestamp: { $gte: period.unixStartDate },
      guildId: interaction.guildId,
      "author.id": user.id,
      ...scope.filter,
    });
    if (cells.length === 0) {
      await interaction.editReply({
        content: `No messages found for ${user.username} in the specified period.`,
      });
      return;
    }

    const activity = summariseActivity(cells);
    const { totalMessages, peak, mostActiveDay } = activity;
    const member = await fetchMember(interaction.guild!, user.id);
    const hours = averagedHours(
      period,
      member?.joinedTimestamp,
      activity.firstTimestamp,
      now.getTime(),
    );

    const { html, ...size } = drawHeatmap(activity);
    const image = await tryRenderHtmlToPng(html, {
      ...size,
      drawnSelector: "svg",
    });
    const imageName = `heatmap-${user.username}.png`;

    // Create embed
    const embed = new EmbedBuilder()
      .setColor("#5865F2")
      .setTitle(`📊 Activity Heatmap - ${user.username}`)
      .setDescription(
        image
          ? `*All times shown in Pacific Time (PST/PDT)*\n*Includes hourly activity pattern and monthly activity over time*`
          : `*All times shown in Pacific Time (PST/PDT)*\n*The picture could not be drawn this time. Try again in a minute.*`,
      )
      .addFields(
        { name: "📅 Period", value: period.label, inline: true },
        {
          name: "📝 Channel",
          value: channel ? channel.toString() : "All public channels",
          inline: true,
        },
        {
          name: "💬 Total Messages",
          value: totalMessages.toString(),
          inline: true,
        },
        {
          name: "🔥 Peak Activity",
          value: `${DAYS[peak.day]} at ${formatTimeBlock(peak.block)} (${countMessages(peak.count)})`,
          inline: false,
        },
        {
          name: "📊 Average Messages/Hour",
          value: (totalMessages / hours).toFixed(2),
          inline: true,
        },
        {
          name: "🌟 Most Active Day",
          value: `${DAYS[mostActiveDay.index]} (${countMessages(mostActiveDay.count)})`,
          inline: true,
        },
        {
          name: "⏰ Most Active Times",
          value: activity.mostActiveBlocks
            .map(({ block }) => formatTimeBlock(block))
            .join(", "),
          inline: true,
        },
      )
      .setImage(image && `attachment://${imageName}`)
      .setFooter({
        text: `From ${period.startDate.toLocaleDateString()} to ${now.toLocaleDateString()}`,
      })
      .setTimestamp();

    await interaction.editReply({
      embeds: [embed],
      files: image ? [new AttachmentBuilder(image, { name: imageName })] : [],
    });
  },
};

// ─── The picture ────────────────────────────────────────────────
// Discord shows it a third as wide as it is drawn, on a light or a dark
// page: large letters, on a surface of its own.

const WIDTH = 1600;
const MARGIN = 40;
/** Space for the names of the rows. */
const GRID_LEFT = 210;
const GRID_WIDTH = WIDTH - MARGIN - GRID_LEFT;
const ROW_HEIGHT = 44;
/** A grid's title, subtitle and column names; its legend; between grids. */
const HEADER_HEIGHT = 140;
const LEGEND_HEIGHT = 70;
const GRID_GAP = 50;

const SURFACE = "#111214";
const TITLE_COLOR = "#FFFFFF";
const LABEL_COLOR = "#DBDEE1";
const EMPTY_COLOR = "#23272A";
const FEWEST_COLOR = "#1E3A8A";
const MOST_COLOR = "#EF4444";

const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

interface Grid {
  title: string;
  subtitle: string;
  rows: string[];
  /** A name for the columns that have one, at the start of the column. */
  columns: (string | null)[];
  /** One list per row. */
  counts: number[][];
}

const gridHeight = ({ rows }: Grid) =>
  HEADER_HEIGHT + rows.length * ROW_HEIGHT + LEGEND_HEIGHT;

/** From blue (one message) to red (the most there are); gray for none. */
function colorOf(count: number, most: number): string {
  if (count === 0) return EMPTY_COLOR;
  const share = most === 1 ? 100 : (100 * (count - 1)) / (most - 1);
  return `color-mix(in srgb, ${MOST_COLOR} ${share.toFixed(1)}%, ${FEWEST_COLOR})`;
}

function drawText(
  text: string,
  x: number,
  y: number,
  { size = 28, color = LABEL_COLOR, anchor = "start", weight = "normal" } = {},
): string {
  return `<text x="${x}" y="${y}" font-size="${size}" fill="${color}" text-anchor="${anchor}" font-weight="${weight}">${text}</text>`;
}

function drawBox(
  x: number,
  y: number,
  width: number,
  height: number,
  fill: string,
) {
  return `<rect x="${x}" y="${y}" width="${width}" height="${height}" fill="${fill}" stroke="${SURFACE}" stroke-width="2"/>`;
}

/** "Messages  [gray] 0   1 [blue to red] 309", at the right edge. */
function drawLegend(most: number, y: number): string {
  const barWidth = 300;
  const barLeft = WIDTH - MARGIN - 110 - barWidth;
  const baseline = y + 26;
  const end = { anchor: "end" };
  return [
    drawText("Messages", barLeft - 150, baseline, end),
    drawBox(barLeft - 125, y, 34, 34, EMPTY_COLOR),
    drawText("0", barLeft - 82, baseline),
    most > 1 ? drawText("1", barLeft - 10, baseline, end) : "",
    drawBox(barLeft, y, barWidth, 34, most > 1 ? "url(#scale)" : MOST_COLOR),
    drawText(String(most), barLeft + barWidth + 10, baseline),
  ].join("");
}

function drawGrid(grid: Grid, top: number): string {
  const { title, subtitle, rows, columns, counts } = grid;
  const most = Math.max(...counts.flat());
  const cellsTop = top + HEADER_HEIGHT;
  const cellWidth = GRID_WIDTH / columns.length;
  const left = (column: number) => GRID_LEFT + column * cellWidth;
  return [
    drawText(title, GRID_LEFT, top + 34, {
      size: 36,
      color: TITLE_COLOR,
      weight: "bold",
    }),
    drawText(subtitle, GRID_LEFT, top + 74),
    ...columns.map((name, column) =>
      name ? drawText(name, left(column), cellsTop - 14) : "",
    ),
    ...rows.map((name, row) =>
      drawText(name, GRID_LEFT - 16, cellsTop + row * ROW_HEIGHT + 32, {
        anchor: "end",
      }),
    ),
    ...counts.flatMap((row, index) =>
      row.map((count, column) =>
        drawBox(
          left(column),
          cellsTop + index * ROW_HEIGHT,
          cellWidth,
          ROW_HEIGHT,
          colorOf(count, most),
        ),
      ),
    ),
    drawLegend(most, cellsTop + rows.length * ROW_HEIGHT + 20),
  ].join("");
}

/** The two grids of the picture: the week, and each year with messages. */
function gridsOf({ heatmapData, monthlyMessages }: ActivitySummary): Grid[] {
  const years = new Map<number, number[]>();
  for (const { year, month, count } of monthlyMessages) {
    const months = years.get(year) ?? Array<number>(12).fill(0);
    months[month - 1] = count;
    years.set(year, months);
  }
  const inOrder = [...years].sort(([first], [second]) => first - second);
  return [
    {
      title: "Hourly Activity Pattern (Day of Week × Time)",
      subtitle: "Pacific Time, 30-minute intervals",
      rows: DAYS,
      // Every second hour: "8:00 PM" as "8 PM"
      columns: heatmapData[0].map((_, block) =>
        block % 4 === 0 ? formatTimeBlock(block).replace(":00", "") : null,
      ),
      counts: heatmapData,
    },
    {
      title: "Monthly Activity Over Time (Year × Month)",
      subtitle: "Pacific Time",
      rows: inOrder.map(([year]) => String(year)),
      columns: MONTHS,
      counts: inOrder.map(([, months]) => months),
    },
  ];
}

export function drawHeatmap(activity: ActivitySummary) {
  const [week, years] = gridsOf(activity);
  const yearsTop = MARGIN + gridHeight(week) + GRID_GAP;
  const height = yearsTop + gridHeight(years);
  const html = `<!DOCTYPE html>
<meta charset="UTF-8">
<body style="margin: 0; background: ${SURFACE}">
<svg width="${WIDTH}" height="${height}" font-family="'Liberation Sans', Arial, sans-serif" style="display: block">
<linearGradient id="scale"><stop stop-color="${FEWEST_COLOR}"/><stop offset="1" stop-color="${MOST_COLOR}"/></linearGradient>
${drawGrid(week, MARGIN)}
${drawGrid(years, yearsTop)}
</svg>`;
  return { html, width: WIDTH, height };
}
