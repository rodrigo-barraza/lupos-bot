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

interface MonthlyYearData {
  year: number;
  data: number[];
}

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

    const scope = scopeStatsToEveryone(interaction.guild, channel?.id);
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

    const image = await generateHeatmapImage(activity);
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

/** One row of twelve months per year in which the member wrote. */
function monthsByYear({ monthlyMessages }: ActivitySummary): MonthlyYearData[] {
  const years = new Map<number, number[]>();
  for (const { year, month, count } of monthlyMessages) {
    const months = years.get(year) ?? Array<number>(12).fill(0);
    months[month - 1] = count;
    years.set(year, months);
  }
  return [...years]
    .map(([year, data]) => ({ year, data }))
    .sort((first, second) => first.year - second.year);
}

// Generate heatmap image using the shared Playwright pipeline
async function generateHeatmapImage(
  activity: ActivitySummary,
): Promise<Buffer | null> {
  const monthlyData = monthsByYear(activity);
  const estimatedHeight = 800 + monthlyData.length * 40;

  // Create HTML content with both heatmaps
  const html = generateHeatmapHTML(
    activity.heatmapData,
    activity.peak.count,
    monthlyData,
    Math.max(...monthlyData.flatMap(({ data }) => data)),
  );

  return tryRenderHtmlToPng(html, {
    width: 1600,
    height: Math.max(1100, estimatedHeight),
    drawnSelector: ".year-label",
    omitBackground: true,
  });
}

// Generate HTML with D3 heatmaps
function generateHeatmapHTML(
  hourlyData: number[][],
  maxHourlyCount: number,
  monthlyData: MonthlyYearData[],
  maxMonthlyCount: number,
): string {
  const hourlyDataJson = JSON.stringify(hourlyData);
  const monthlyDataJson = JSON.stringify(monthlyData);

  return `
<!DOCTYPE html>
<html>
<head>
    <meta charset="UTF-8">
    <style>
        body {
            margin: 0;
            padding: 20px;
            background: transparent;
            font-family: 'Segoe UI', Arial, sans-serif;
            color: #FFFFFF;
        }
        #heatmap-container {
            width: 1600px;
            height: 1100px;
        }
        .cell {
            stroke: #23272A;
            stroke-width: 1px;
        }
        .cell:hover {
            stroke: #FFFFFF;
            stroke-width: 2px;
        }
        .day-label, .hour-label, .month-label, .year-label {
            font-size: 12px;
            fill: #B9BBBE;
            font-weight: 500;
        }
        .title {
            font-size: 24px;
            fill: #FFFFFF;
            font-weight: bold;
        }
        .subtitle {
            font-size: 14px;
            fill: #B9BBBE;
            font-weight: normal;
        }
        .section-title {
            font-size: 18px;
            fill: #FFFFFF;
            font-weight: bold;
        }
        .legend-text {
            font-size: 12px;
            fill: #B9BBBE;
        }
        .legend-title {
            font-size: 14px;
            fill: #FFFFFF;
            font-weight: bold;
        }
    </style>
</head>
<body>
    <div id="heatmap-container"></div>
    <script src="https://d3js.org/d3.v7.min.js"></script>
    <script>
        const hourlyData = ${hourlyDataJson};
        const maxHourlyCount = ${maxHourlyCount};
        const monthlyData = ${monthlyDataJson};
        const maxMonthlyCount = ${maxMonthlyCount};
        const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
        const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        
        // Convert block index to time string
        function blockToTime(block) {
            const hour = Math.floor(block / 2);
            const minute = (block % 2) * 30;
            const period = hour >= 12 ? 'PM' : 'AM';
            const displayHour = hour === 0 ? 12 : hour > 12 ? hour - 12 : hour;
            return displayHour + ':' + (minute === 0 ? '00' : minute) + ' ' + period;
        }
        
        // Calculate dimensions
        const svgWidth = 1600;
        const hourlyMargin = {top: 80, right: 40, bottom: 80, left: 100};
        const hourlyWidth = svgWidth - hourlyMargin.left - hourlyMargin.right;
        const hourlyHeight = 400 - hourlyMargin.top - hourlyMargin.bottom;
        
        const monthlyMargin = {top: 80, right: 40, bottom: 60, left: 100};
        const monthlyWidth = svgWidth - monthlyMargin.left - monthlyMargin.right;
        const monthlyYears = monthlyData.length;
        const monthlyCellHeight = 40;
        const monthlyHeight = monthlyYears * monthlyCellHeight;
        
        // Calculate total SVG height
        const hourlyTotalHeight = hourlyHeight + hourlyMargin.top + hourlyMargin.bottom;
        const monthlyTotalHeight = monthlyHeight + monthlyMargin.top + monthlyMargin.bottom;
        const totalHeight = hourlyTotalHeight + monthlyTotalHeight + 40; // 40px gap between heatmaps
        
        // Create main SVG
        const svg = d3.select('#heatmap-container')
            .append('svg')
            .attr('width', svgWidth)
            .attr('height', totalHeight);
        
        // ========== HOURLY HEATMAP ==========
        const hourlyCellWidth = hourlyWidth / 48;
        const hourlyCellHeight = hourlyHeight / 7;
        
        // Color scale for hourly
        const hourlyColorScale = d3.scaleSequential()
            .domain([0, maxHourlyCount])
            .interpolator(d3.interpolateRgb("#1e3a8a", "#ef4444"));
        
        const hourlyGroup = svg.append('g')
            .attr('transform', 'translate(' + hourlyMargin.left + ',' + hourlyMargin.top + ')');
        
        // Hourly title
        hourlyGroup.append('text')
            .attr('class', 'section-title')
            .attr('x', hourlyWidth / 2)
            .attr('y', -50)
            .attr('text-anchor', 'middle')
            .text('Hourly Activity Pattern (Day of Week × Time)');
        
        // Hourly subtitle
        hourlyGroup.append('text')
            .attr('class', 'subtitle')
            .attr('x', hourlyWidth / 2)
            .attr('y', -30)
            .attr('text-anchor', 'middle')
            .text('(Pacific Time - 30 minute intervals)');
        
        // Create hourly cells
        days.forEach((day, dayIndex) => {
            for (let block = 0; block < 48; block++) {
                const count = hourlyData[dayIndex][block];
                const color = count === 0 ? '#23272A' : hourlyColorScale(count);
                
                hourlyGroup.append('rect')
                     .attr('class', 'cell')
                     .attr('x', block * hourlyCellWidth)
                     .attr('y', dayIndex * hourlyCellHeight)
                     .attr('width', hourlyCellWidth)
                     .attr('height', hourlyCellHeight)
                     .attr('fill', color)
                     .append('title')
                     .text(day + ' ' + blockToTime(block) + ' - ' + count + ' messages');
            }
        });
        
        // Hourly day labels
        hourlyGroup.selectAll('.day-label')
            .data(days)
            .enter()
            .append('text')
            .attr('class', 'day-label')
            .attr('x', -10)
            .attr('y', (d, i) => i * hourlyCellHeight + hourlyCellHeight / 2)
            .attr('dy', '.35em')
            .attr('text-anchor', 'end')
            .text(d => d);
        
        // Hourly hour labels (every 2 hours = every 4 blocks)
        const timeLabels = [];
        for (let block = 0; block < 48; block += 4) {
            timeLabels.push({ block: block, time: blockToTime(block) });
        }
        
        hourlyGroup.selectAll('.hour-label')
            .data(timeLabels)
            .enter()
            .append('text')
            .attr('class', 'hour-label')
            .attr('x', d => d.block * hourlyCellWidth)
            .attr('y', -10)
            .attr('text-anchor', 'start')
            .text(d => d.time);
        
        // Hourly legend
        const hourlyLegendWidth = 300;
        const hourlyLegendHeight = 20;
        const hourlyLegendX = hourlyWidth - hourlyLegendWidth - 20;
        const hourlyLegendY = hourlyHeight + 20;
        
        hourlyGroup.append('text')
            .attr('class', 'legend-title')
            .attr('x', hourlyLegendX)
            .attr('y', hourlyLegendY - 10)
            .text('Message Count');
        
        const hourlyDefs = svg.append('defs');
        const hourlyGradient = hourlyDefs.append('linearGradient')
            .attr('id', 'hourly-legend-gradient')
            .attr('x1', '0%')
            .attr('x2', '100%');
        
        hourlyGradient.append('stop')
            .attr('offset', '0%')
            .attr('stop-color', '#1e3a8a');
        
        hourlyGradient.append('stop')
            .attr('offset', '100%')
            .attr('stop-color', '#ef4444');
        
        hourlyGroup.append('rect')
            .attr('x', hourlyLegendX)
            .attr('y', hourlyLegendY)
            .attr('width', hourlyLegendWidth)
            .attr('height', hourlyLegendHeight)
            .style('fill', 'url(#hourly-legend-gradient)')
            .style('stroke', '#23272A')
            .style('stroke-width', 2);
        
        hourlyGroup.append('text')
            .attr('class', 'legend-text')
            .attr('x', hourlyLegendX)
            .attr('y', hourlyLegendY + hourlyLegendHeight + 15)
            .attr('text-anchor', 'start')
            .text('0');
        
        hourlyGroup.append('text')
            .attr('class', 'legend-text')
            .attr('x', hourlyLegendX + hourlyLegendWidth)
            .attr('y', hourlyLegendY + hourlyLegendHeight + 15)
            .attr('text-anchor', 'end')
            .text(maxHourlyCount);
        
        // ========== MONTHLY HEATMAP ==========
        if (monthlyData.length > 0) {
            const monthlyYOffset = hourlyTotalHeight + 40;
            
            const monthlyCellWidth = monthlyWidth / 12;
            
            // Color scale for monthly
            const monthlyColorScale = d3.scaleSequential()
                .domain([0, maxMonthlyCount])
                .interpolator(d3.interpolateRgb("#1e3a8a", "#ef4444"));
            
            const monthlyGroup = svg.append('g')
                .attr('transform', 'translate(' + monthlyMargin.left + ',' + (monthlyYOffset + monthlyMargin.top) + ')');
            
            // Monthly title
            monthlyGroup.append('text')
                 .attr('class', 'section-title')
                 .attr('x', monthlyWidth / 2)
                 .attr('y', -50)
                 .attr('text-anchor', 'middle')
                 .text('Monthly Activity Over Time (Year × Month)');
            
            // Create monthly cells
            monthlyData.forEach((yearData, yearIndex) => {
                for (let month = 0; month < 12; month++) {
                    const count = yearData.data[month];
                    const color = count === 0 ? '#23272A' : monthlyColorScale(count);
                    
                    monthlyGroup.append('rect')
                        .attr('class', 'cell')
                        .attr('x', month * monthlyCellWidth)
                        .attr('y', yearIndex * monthlyCellHeight)
                        .attr('width', monthlyCellWidth)
                        .attr('height', monthlyCellHeight)
                        .attr('fill', color)
                        .append('title')
                        .text(months[month] + ' ' + yearData.year + ' - ' + count + ' messages');
                }
            });
            
            // Year labels
            monthlyGroup.selectAll('.year-label')
                .data(monthlyData)
                .enter()
                .append('text')
                .attr('class', 'year-label')
                .attr('x', -10)
                .attr('y', (d, i) => i * monthlyCellHeight + monthlyCellHeight / 2)
                .attr('dy', '.35em')
                .attr('text-anchor', 'end')
                .text(d => d.year);
            
            // Month labels
            monthlyGroup.selectAll('.month-label')
                .data(months)
                .enter()
                .append('text')
                .attr('class', 'month-label')
                .attr('x', (d, i) => i * monthlyCellWidth + monthlyCellWidth / 2)
                .attr('y', -10)
                .attr('text-anchor', 'middle')
                .text(d => d);
            
            // Monthly legend
            const monthlyLegendWidth = 300;
            const monthlyLegendHeight = 20;
            const monthlyLegendX = monthlyWidth - monthlyLegendWidth - 20;
            const monthlyLegendY = monthlyHeight + 20;
            
            monthlyGroup.append('text')
                .attr('class', 'legend-title')
                .attr('x', monthlyLegendX)
                .attr('y', monthlyLegendY - 10)
                .text('Message Count');
            
            const monthlyDefs = svg.append('defs');
            const monthlyGradient = hourlyDefs.append('linearGradient')
                .attr('id', 'monthly-legend-gradient')
                .attr('x1', '0%')
                .attr('x2', '100%');
            
            monthlyGradient.append('stop')
                .attr('offset', '0%')
                .attr('stop-color', '#1e3a8a');
            
            monthlyGradient.append('stop')
                .attr('offset', '100%')
                .attr('stop-color', '#ef4444');
            
            monthlyGroup.append('rect')
                .attr('x', monthlyLegendX)
                .attr('y', monthlyLegendY)
                .attr('width', monthlyLegendWidth)
                .attr('height', monthlyLegendHeight)
                .style('fill', 'url(#monthly-legend-gradient)')
                .style('stroke', '#23272A')
                .style('stroke-width', 2);
            
            monthlyGroup.append('text')
                .attr('class', 'legend-text')
                .attr('x', monthlyLegendX)
                .attr('y', monthlyLegendY + monthlyLegendHeight + 15)
                .attr('text-anchor', 'start')
                .text('0');
            
            monthlyGroup.append('text')
                .attr('class', 'legend-text')
                .attr('x', monthlyLegendX + monthlyLegendWidth)
                .attr('y', monthlyLegendY + monthlyLegendHeight + 15)
                .attr('text-anchor', 'end')
                .text(maxMonthlyCount);
        }
    </script>
</body>
</html>
    `;
}
