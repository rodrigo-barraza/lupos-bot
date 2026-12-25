// ============================================================
// ChannelAnalytics — Reports-mode console analytics
// ============================================================
// How active each channel is, and who is active there, as tables on the
// console. DiscordUtilityService keeps thin delegating wrappers.
// Note: this module imports DiscordUtilityService back (for
// fetchMessages), but only accesses it lazily inside function
// bodies, which keeps the circular import safe.
// ============================================================

import TemporalHelpers from "#root/utilities/TemporalHelpers.ts";
import utilities from "#root/utilities.ts";
const { consoleLog } = utilities;
import config from "#root/config.ts";
import { ChannelType } from "discord.js";
import type { Client, Guild, TextChannel } from "discord.js";
import { MILLISECONDS_PER_DAY } from "#root/constants.ts";
import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import {
  mergeUserStats,
  printRanking,
  printSummary,
  printTopUsers,
} from "#root/services/discord/ChannelActivityReport.ts";
import { scanChannelActivity } from "#root/services/discord/ChannelActivityScan.ts";
import type {
  ActivityChannelResult,
  ActivityRun,
} from "#root/services/discord/ChannelActivityScan.ts";
import { errorMessage } from "#root/services/discord/errors.ts";
import { DISCORD_CHANNELS } from "@rodrigo-barraza/utilities-library/taxonomy";

const MONTHS_TO_ANALYZE = 36;
const CONCURRENT_CHANNELS = 10; // Number of channels to process simultaneously

const excludedCategories = [
  // 'Archived',
  // 'Archived02',
  // 'Archived: First Purge',
  // 'Archived: SOD',
  // 'Archived: Alliance',
  // 'Archived: WoW Classes',
  "⚒ Administration",
  "Info",
  "Welcome",
  "commands",
];

const excludedChannels = [
  "609498307626008576",
  DISCORD_CHANNELS.politics,
  DISCORD_CHANNELS.sportsmane,
];

/** The text channels the report counts. */
function eligibleChannelsOf(guild: Guild): TextChannel[] {
  const eligibleChannels: TextChannel[] = [];
  for (const channel of guild.channels.cache.values()) {
    if (
      channel.type === ChannelType.GuildText &&
      channel.parent &&
      !excludedCategories.includes(channel.parent.name) &&
      !excludedChannels.includes(channel.id)
    ) {
      eligibleChannels.push(channel);
    }
  }
  return eligibleChannels;
}

/** Process channels in batches with concurrency limit */
async function scanInBatches(
  run: ActivityRun,
  eligibleChannels: TextChannel[],
): Promise<ActivityChannelResult[]> {
  const results: (ActivityChannelResult | null)[] = [];
  for (let i = 0; i < eligibleChannels.length; i += CONCURRENT_CHANNELS) {
    const batch = eligibleChannels.slice(i, i + CONCURRENT_CHANNELS);
    const batchNumber = Math.floor(i / CONCURRENT_CHANNELS) + 1;
    const totalBatches = Math.ceil(
      eligibleChannels.length / CONCURRENT_CHANNELS,
    );

    console.log(`\n========================================`);
    console.log(
      `[BATCH ${batchNumber}/${totalBatches}] Processing ${batch.length} channels concurrently...`,
    );
    console.log(`========================================`);

    const batchPromises = batch.map(
      (channel: TextChannel, batchIndex: number) =>
        scanChannelActivity(run, channel, i + batchIndex + 1),
    );

    const batchResults = await Promise.all(batchPromises);
    results.push(...batchResults);

    console.log(`\n[BATCH ${batchNumber}/${totalBatches}] Completed`);
  }
  return results.filter((result) => result !== null);
}

const ChannelAnalytics = {
  async displayAllChannelActivity(client: Client) {
    const periodText =
      (MONTHS_TO_ANALYZE as number) === 1
        ? "1 month"
        : `${MONTHS_TO_ANALYZE} months`;

    const startTime = Date.now();
    consoleLog(">", `Displaying all channel activity (past ${periodText})`);
    console.log("[START] Beginning channel activity analysis...");
    console.log(`[START] Started at: ${new Date(startTime).toISOString()}`);
    console.log(
      `[CONFIG] Processing ${CONCURRENT_CHANNELS} channels concurrently`,
    );

    const guild = client.guilds.cache.get(config.GUILD_ID_PRIMARY!);
    if (!guild) {
      console.error("[ERROR] Primary guild not found");
      return;
    }
    console.log(
      `[GUILD] Found guild: ${guild.name} with ${guild.channels.cache.size} total channels`,
    );

    console.log(
      `[FILTER] Excluding categories: ${excludedCategories.join(", ")}`,
    );
    console.log(
      `[FILTER] Excluding ${excludedChannels.length} specific channels`,
    );

    const now = TemporalHelpers.now();
    const cutoffDate = TemporalHelpers.minus(now, {
      months: MONTHS_TO_ANALYZE,
    });
    console.log(`[TIME] Current time: ${TemporalHelpers.nowISO()}`);
    console.log(
      `[TIME] Cutoff date (${periodText} ago): ${cutoffDate.toInstant().toString()}`,
    );

    const eligibleChannels = eligibleChannelsOf(guild);
    const run: ActivityRun = {
      client,
      periodText,
      cutoffDate,
      eligibleChannelCount: eligibleChannels.length,
      processedChannelCount: 0,
      totalFetchCount: 0,
    };
    console.log(
      `[CHANNELS] Found ${run.eligibleChannelCount} eligible text channels to process`,
    );
    console.log("----------------------------------------");

    const results = await scanInBatches(run, eligibleChannels);
    const channelStats = results.map(({ channelStat }) => channelStat);
    const globalUserStats = mergeUserStats(results);

    console.log("\n----------------------------------------");
    console.log("[SORT] Sorting channels by average messages per day...");
    channelStats.sort(
      (a, b) => b.averageMessagesPerDay - a.averageMessagesPerDay,
    );
    console.log("[SORT] Sorting complete (by average messages/day)");

    printRanking(channelStats, periodText, now);
    printSummary(
      run,
      channelStats,
      Object.keys(globalUserStats).length,
      CONCURRENT_CHANNELS,
      startTime,
    );
    printTopUsers(globalUserStats, periodText);

    console.log("\n[END] Channel activity analysis complete!");
    consoleLog(">", "displayAllChannelActivity");
  },
  async calculateMessagesSentOnAveragePerDayInChannel(
    client: Client,
    channelId: string,
  ) {
    console.log(
      `Calculating average messages sent in channel ${channelId} over the date range in the messages...`,
    );
    const channel = client.channels.cache.get(channelId);
    if (!channel) {
      console.log(
        `Channel with ID ${channelId} not found or is not a text channel.`,
      );
      return;
    }

    const now = Date.now();

    let messageCount = 0;
    let lastMessageDate = null;

    try {
      const fetchResult = await DiscordUtilityService.fetchMessages(
        client,
        channel.id,
        {
          limit: 100,
        },
      );
      if (!fetchResult) return;
      const recentMessages = fetchResult.reverse();
      for (const recentMsg of recentMessages.values()) {
        messageCount++;
        if (
          !lastMessageDate ||
          recentMsg.createdTimestamp > lastMessageDate.getTime()
        ) {
          lastMessageDate = new Date(recentMsg.createdTimestamp);
        }
      }
    } catch (error: unknown) {
      console.log(
        `Error fetching messages from channel ${(channel as TextChannel).name}: ${errorMessage(error)}`,
      );
      return;
    }

    const daysSinceStart = Math.max(
      1,
      Math.ceil(
        (now - (lastMessageDate?.getTime() || now)) / MILLISECONDS_PER_DAY,
      ),
    );
    const averageMessagesPerHour = (
      messageCount /
      (daysSinceStart * 24)
    ).toFixed(2);

    console.log(`Channel: ${(channel as TextChannel).name}`);
    console.log(
      `Messages sent in the last ${daysSinceStart} days: ${messageCount}`,
    );
    console.log(`Average messages sent per hour: ${averageMessagesPerHour}`);
    if (lastMessageDate) {
      console.log(`Last message date: ${lastMessageDate.toISOString()}`);
    } else {
      console.log("No messages found in the specified period.");
    }
  },
};

export default ChannelAnalytics;
