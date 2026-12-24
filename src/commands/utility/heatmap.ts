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
import { WOLF_PURPLE } from "#root/constants.ts";
import { SURFACE } from "./statsPicture.ts";
import { COUNTED_MESSAGES } from "#root/constants/QueryFilters.ts";
import { fetchMember } from "#root/services/discord/AgentActionGuards.ts";
import { scopeStatsToEveryone } from "#root/services/discord/ChannelVisibility.ts";
import {
  DAYS,
  countMessages,
  formatSince,
  gridPeak,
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
    const member = await fetchMember(interaction.guild!, user.id);
    const name = member?.displayName ?? user.displayName;
    const week = hoursOf(activity);
    const peak = gridPeak(week);

    const { html, ...size } = drawHeatmap(week, activity.monthlyMessages);
    const image = await tryRenderHtmlToPng(html, {
      ...size,
      drawnSelector: "svg",
    });
    const imageName = "heatmap.png";

    const lines = [
      `**${countMessages(activity.totalMessages)}**, most on ${DAYS[peak.row]}s around ${formatHour(peak.column)}`,
    ];
    if (!image) {
      lines.push(
        "The picture could not be drawn this time. Try again in a minute.",
      );
    }
    const where = channel ? `#${channel.name}` : "all public channels";
    const embed = new EmbedBuilder()
      .setColor(WOLF_PURPLE)
      .setTitle(`When ${name} chats`)
      .setDescription(lines.join("\n"))
      .setImage(image && `attachment://${imageName}`)
      .setFooter({
        text: `Pacific Time · ${where} · ${formatSince(period.startDate)}`,
      });

    await interaction.editReply({
      embeds: [embed],
      files: image ? [new AttachmentBuilder(image, { name: imageName })] : [],
    });
  },
};

// ─── The numbers ────────────────────────────────────────────────

/** 7 days × 24 hours. */
function hoursOf({ heatmapData }: ActivitySummary): number[][] {
  return heatmapData.map((blocks) =>
    Array.from(
      { length: 24 },
      (_, hour) => blocks[hour * 2] + blocks[hour * 2 + 1],
    ),
  );
}

/** "9 pm" */
function formatHour(hour: number): string {
  return `${hour % 12 || 12} ${hour >= 12 ? "pm" : "am"}`;
}

/** Two digits that count, 1,234 as 1,200; never more than there were. */
function rounded(count: number): number {
  const step = 10 ** Math.max(0, Math.floor(Math.log10(count)) - 1);
  return Math.max(1, Math.floor(count / step) * step);
}

/**
 * Where each color begins, one message first. The steps follow how the hours
 * are spread, so that one busy night does not make all the others look alike.
 */
export function stepsOf(week: number[][]): number[] {
  const counts = week
    .flat()
    .filter((count) => count > 0)
    .sort((first, second) => first - second);
  const starts = [0.25, 0.5, 0.8, 0.95].map((share) =>
    rounded(counts[Math.floor(share * (counts.length - 1))]),
  );
  return [...new Set([1, ...starts])];
}

// ─── The picture ────────────────────────────────────────────────
// Laid out at the width Discord shows it on a phone and drawn three times as
// large, on a surface of its own: the page may be light or dark.

const SCALE = 3;
const WIDTH = 400;
/** Space for the names of the days, and at the right edge. */
const LEFT = 36;
const RIGHT = 10;
const INNER = WIDTH - LEFT - RIGHT;
const GRID_TOP = 26;
const CELL_WIDTH = INNER / 24;
const CELL_HEIGHT = 20;
const BAR_HEIGHT = 46;
/** One month alone is a bar, not a wall. */
const WIDEST_BAR = 24;

const TITLE_COLOR = "#F2F3F5";
const LABEL_COLOR = "#B5BAC1";
const EMPTY_COLOR = "#303238";
const RAMP = ["#0F4A96", "#1B64BE", "#338CED", "#84B9F3", "#CCE3FD"];

const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

type MonthlyCount = ActivitySummary["monthlyMessages"][number];

function drawText(
  text: string,
  x: number,
  y: number,
  { size = 12, color = LABEL_COLOR, anchor = "start", weight = "normal" } = {},
): string {
  return `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" font-size="${size}" fill="${color}" text-anchor="${anchor}" font-weight="${weight}">${text}</text>`;
}

function drawBox(
  x: number,
  y: number,
  width: number,
  height: number,
  look: string,
): string {
  return `<rect x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${width.toFixed(2)}" height="${height.toFixed(2)}" ${look}/>`;
}

/** The colors the steps take: with fewer steps, the ones furthest apart. */
function colorsOf(steps: number[]): string[] {
  if (steps.length === 1) return [RAMP[2]];
  return steps.map(
    (_, index) =>
      RAMP[Math.round((index * (RAMP.length - 1)) / (steps.length - 1))],
  );
}

function drawWeek(week: number[][], steps: number[]): string {
  const colors = colorsOf(steps);
  const left = (hour: number) => LEFT + hour * CELL_WIDTH;
  const top = (day: number) => GRID_TOP + day * CELL_HEIGHT;
  const colorOf = (count: number) =>
    count === 0
      ? EMPTY_COLOR
      : colors[steps.findLastIndex((start) => count >= start)];
  const peak = gridPeak(week);
  return [
    ...[0, 6, 12, 18].map((hour) =>
      drawText(
        hour === 12 ? "noon" : formatHour(hour),
        left(hour) + 1,
        GRID_TOP - 9,
      ),
    ),
    ...DAYS.map((day, row) =>
      drawText(day.slice(0, 3), LEFT - 6, top(row) + 14, { anchor: "end" }),
    ),
    ...week.flatMap((hours, day) =>
      hours.map((count, hour) =>
        drawBox(
          left(hour) + 1,
          top(day) + 1,
          CELL_WIDTH - 2,
          CELL_HEIGHT - 2,
          `rx="3" fill="${colorOf(count)}"`,
        ),
      ),
    ),
    drawBox(
      left(peak.column) - 0.5,
      top(peak.row) - 0.5,
      CELL_WIDTH + 1,
      CELL_HEIGHT + 1,
      'rx="4" fill="none" stroke="#FFFFFF" stroke-width="1.6"',
    ),
  ].join("");
}

/** "Messages  [gray] 0  [blue] 1+  [lighter] 15+", left to right. */
function drawLegend(steps: number[], top: number): string {
  const short = new Intl.NumberFormat("en-US", { notation: "compact" });
  const colors = colorsOf(steps);
  const entries = [
    [EMPTY_COLOR, "0"],
    ...steps.map((start, index) => [colors[index], `${short.format(start)}+`]),
  ];
  let x = LEFT + 60;
  const parts = [drawText("Messages", LEFT, top + 10)];
  for (const [color, label] of entries) {
    parts.push(
      drawBox(x, top, 12, 12, `rx="3" fill="${color}"`),
      drawText(label, x + 16, top + 10, { color: TITLE_COLOR }),
    );
    x += 23 + label.length * 6.4;
  }
  return parts.join("");
}

/** How wide a year is written. */
const YEAR_WIDTH = 28;

/** Where the years go: below their January, the newest first to get a place. */
function placeYears(januaries: number[], left: (index: number) => number) {
  const placed: { index: number; x: number }[] = [];
  let limit = WIDTH - RIGHT;
  for (const index of januaries.toReversed()) {
    const fits = left(index) + YEAR_WIDTH <= limit;
    // Only the newest may stand left of its month, at the edge.
    if (!fits && placed.length > 0) continue;
    const x = Math.min(left(index), limit - YEAR_WIDTH);
    placed.push({ index, x });
    limit = x - 4;
  }
  return placed;
}

/** A bar per month from the first one on, the busiest named in the title. */
function drawMonths(months: MonthlyCount[], top: number): string {
  const indexOf = ({ year, month }: { year: number; month: number }) =>
    year * 12 + month - 1;
  const first = Math.min(...months.map(indexOf));
  const last = Math.max(...months.map(indexOf));
  const step = INNER / (last - first + 1);
  const left = (index: number) => LEFT + (index - first) * step;
  const nameOf = (index: number) =>
    `${MONTHS[index % 12]} ${Math.floor(index / 12)}`;

  const counts = months.map(({ count }) => count);
  const most = Math.max(...counts);
  const peak = months.find(({ count }) => count === most)!;
  // One month far above the rest is cut off, or the rest would be flat.
  const second = Math.max(0, ...counts.filter((count) => count !== most));
  const isCut = second > 0 && most > 2.5 * second;
  const highest = isCut ? second * 1.5 : most;

  const width = Math.min(WIDEST_BAR, Math.max(1.6, step - (step > 8 ? 2 : 1)));
  const base = top + 22 + BAR_HEIGHT;
  const isNewYear = (index: number) => index % 12 === 0;
  const all = Array.from({ length: last - first + 1 }, (_, i) => first + i);
  const years = placeYears(all.filter(isNewYear), left);
  const cutAt = left(indexOf(peak));
  return [
    drawText("By month", LEFT, top + 10, {
      size: 13,
      color: TITLE_COLOR,
      weight: "bold",
    }),
    drawText(
      `most in ${nameOf(indexOf(peak))}: ${most.toLocaleString("en-US")}`,
      WIDTH - RIGHT,
      top + 10,
      { anchor: "end" },
    ),
    ...months.map((month) => {
      const share = Math.min(1, month.count / highest);
      const height = Math.max(1.5, share * BAR_HEIGHT);
      const color = month === peak ? RAMP[4] : RAMP[2];
      return drawBox(
        left(indexOf(month)),
        base - height,
        width,
        height,
        `rx="${Math.min(1.4, height / 2)}" fill="${color}"`,
      );
    }),
    isCut
      ? `<path d="M${(cutAt - 2.5).toFixed(1)} ${base - BAR_HEIGHT + 13} l${(width + 5).toFixed(1)} -4 v3.4 l-${(width + 5).toFixed(1)} 4z" fill="${SURFACE}"/>`
      : "",
    drawBox(LEFT, base, INNER, 1, 'fill="#4E5058"'),
    ...(years.length > 0
      ? years.map(({ index, x }) => drawText(String(index / 12), x, base + 15))
      : [drawText(nameOf(first), LEFT, base + 15)]),
  ].join("");
}

export function drawHeatmap(week: number[][], months: MonthlyCount[]) {
  const steps = stepsOf(week);
  const legendTop = GRID_TOP + 7 * CELL_HEIGHT + 12;
  const monthsTop = legendTop + 28;
  const height = monthsTop + 22 + BAR_HEIGHT + 24;
  const html = `<!DOCTYPE html>
<meta charset="UTF-8">
<body style="margin: 0; background: ${SURFACE}">
<svg width="${WIDTH * SCALE}" height="${height * SCALE}" viewBox="0 0 ${WIDTH} ${height}" font-family="'Liberation Sans', Arial, sans-serif" style="display: block">
${drawWeek(week, steps)}
${drawLegend(steps, legendTop)}
${drawMonths(months, monthsTop)}
</svg>`;
  return { html, width: WIDTH * SCALE, height: height * SCALE };
}
