// ============================================================
// ChannelActivityReport — print what the channel scans found
// ============================================================
// Three tables for the console: the channels by messages a day, the
// totals, and the members who said the most.
// ============================================================

import TemporalHelpers from "#root/utilities/TemporalHelpers.ts";
import type {
  ActivityChannelResult,
  ActivityRun,
  ChannelStat,
  UserStat,
} from "#root/services/discord/ChannelActivityScan.ts";

/** Each member's messages over all channels. */
export function mergeUserStats(
  results: ActivityChannelResult[],
): Record<string, UserStat> {
  const globalUserStats: Record<string, UserStat> = {};
  for (const result of results) {
    for (const [userId, data] of Object.entries(result.localUserStats)) {
      if (!globalUserStats[userId]) {
        globalUserStats[userId] = {
          username: data.username,
          totalMessages: 0,
          channels: new Set(),
        };
      }
      globalUserStats[userId].totalMessages += data.totalMessages;
      for (const channelName of data.channels) {
        globalUserStats[userId].channels.add(channelName);
      }
    }
  }
  return globalUserStats;
}

/** One row of the ranking. */
function rankingRow(
  stat: ChannelStat,
  index: number,
  now: Temporal.ZonedDateTime,
): string {
  const rank = (index + 1).toString().padStart(4, " ");
  const avgPerDay = stat.averageMessagesPerDay.toFixed(2).padStart(7, " ");
  const messageCount = stat.messageCount.toString().padStart(8, " ");
  const uniqueUsers = stat.uniqueUsers.toString().padStart(5, " ");

  let daysSinceLastMessage = "N/A";
  if (stat.lastMessageDate) {
    const daysDiff = TemporalHelpers.diffIn(now, stat.lastMessageDate, "days");
    daysSinceLastMessage = daysDiff.toFixed(0).padStart(8, " ");
  } else {
    daysSinceLastMessage = daysSinceLastMessage.padStart(8, " ");
  }

  const category = stat.categoryName.substring(0, 20).padEnd(20, " ");
  const channelName = stat.channel.name.substring(0, 20).padEnd(20, " ");

  let topUsersStr: string;
  if (stat.topUsers.length > 0) {
    topUsersStr = stat.topUsers
      .slice(0, 3)
      .map(
        (user, userIndex: number) =>
          `${userIndex + 1}. ${user.username} (${user.count})`,
      )
      .join(", ");
  } else {
    topUsersStr = "No activity";
  }

  return `${rank} | ${avgPerDay} | ${messageCount} | ${uniqueUsers} | ${daysSinceLastMessage} | ${category} | ${channelName} | ${topUsersStr}`;
}

/** The channels, in the order given. */
export function printRanking(
  channelStats: ChannelStat[],
  periodText: string,
  now: Temporal.ZonedDateTime,
): void {
  console.log(`\n=== Channel Activity Report (Past ${periodText}) ===`);
  console.log("=== Sorted by Average Messages Per Day ===\n");
  console.log(
    "Rank | Avg/Day | Messages | Users | Days Ago | Category            | Channel Name         | Top 3 Users",
  );
  console.log(
    "-----|---------|----------|-------|----------|---------------------|----------------------|-------------",
  );

  channelStats.forEach((stat, index: number) => {
    console.log(rankingRow(stat, index, now));
  });
}

/** The totals; `channelStats` is ranked, the most active one first. */
export function printSummary(
  { periodText, processedChannelCount, totalFetchCount }: ActivityRun,
  channelStats: ChannelStat[],
  totalUniqueUsers: number,
  concurrentChannels: number,
  startTime: number,
): void {
  const totalMessages = channelStats.reduce(
    (sum, stat) => sum + stat.messageCount,
    0,
  );
  const activeChannels = channelStats.filter(
    (stat) => stat.messageCount > 0,
  ).length;
  const inactiveChannels = channelStats.filter(
    (stat) => stat.messageCount === 0,
  ).length;
  const mostActiveByAverage = channelStats[0];

  const endTime = Date.now();
  const totalTimeSeconds = ((endTime - startTime) / 1000).toFixed(2);
  const totalTimeMinutes = (Number(totalTimeSeconds) / 60).toFixed(2);

  console.log("\n=== Summary ===");
  console.log(`[SUMMARY] Total messages (${periodText}): ${totalMessages}`);
  console.log(`[SUMMARY] Active channels: ${activeChannels}`);
  console.log(`[SUMMARY] Inactive channels: ${inactiveChannels}`);
  console.log(
    `[SUMMARY] Most active channel (by avg/day): ${mostActiveByAverage?.channel.name || "N/A"} (${mostActiveByAverage?.averageMessagesPerDay.toFixed(2) || 0} messages/day)`,
  );
  console.log(`[SUMMARY] Total channels processed: ${processedChannelCount}`);
  console.log(`[SUMMARY] Total API fetches made: ${totalFetchCount}`);
  console.log(
    `[SUMMARY] Average fetches per channel: ${(totalFetchCount / processedChannelCount).toFixed(2)}`,
  );
  console.log(
    `[SUMMARY] Total unique users across all channels: ${totalUniqueUsers}`,
  );
  console.log(`[SUMMARY] Concurrent channels setting: ${concurrentChannels}`);
  console.log(
    `[SUMMARY] Total execution time: ${totalTimeSeconds} seconds (${totalTimeMinutes} minutes)`,
  );
  console.log(`[SUMMARY] Completed at: ${new Date(endTime).toISOString()}`);
}

/** The ten members who said the most, over all channels. */
export function printTopUsers(
  globalUserStats: Record<string, UserStat>,
  periodText: string,
): void {
  const topTenUsers = Object.entries(globalUserStats)
    .sort(([, a], [, b]) => b.totalMessages - a.totalMessages)
    .slice(0, 10)
    .map(([_userId, data]) => ({
      username: data.username,
      totalMessages: data.totalMessages,
      channelCount: data.channels.size,
    }));

  console.log(`\n=== Top 10 Most Active Users (Past ${periodText}) ===`);
  console.log(
    "Rank | Username                | Total Messages | Active Channels",
  );
  console.log(
    "-----|-------------------------|----------------|----------------",
  );

  topTenUsers.forEach((user, index: number) => {
    const rank = (index + 1).toString().padStart(4, " ");
    const username = user.username.substring(0, 23).padEnd(23, " ");
    const totalMsgs = user.totalMessages.toString().padStart(14, " ");
    const channelCount = user.channelCount.toString().padStart(15, " ");

    console.log(`${rank} | ${username} | ${totalMsgs} | ${channelCount}`);
  });
}
