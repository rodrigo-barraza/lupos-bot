// ============================================================
// ChannelActivityScan — read a channel, and count who says how much
// ============================================================
// The part of the activity report that asks Discord: each channel is read
// back to the start of the period, with its progress on the console.
// ============================================================

import { Collection } from "discord.js";
import type { Client, Message, TextChannel } from "discord.js";
import { errorMessage, errorStack } from "#root/services/discord/errors.ts";
import TemporalHelpers from "#root/utilities/TemporalHelpers.ts";

/** Represents a channel stat entry from the activity analysis. */
export interface ChannelStat {
  channel: TextChannel;
  messageCount: number;
  uniqueUsers: number;
  topUsers: { username: string; count: number }[];
  averageMessagesPerDay: number;
  lastMessageDate: Temporal.ZonedDateTime | null;
  categoryName: string;
}

/** Per-user global stats across all channels. */
export interface UserStat {
  username: string;
  totalMessages: number;
  channels: Set<string>;
}

/** What the report learns from one channel. */
export interface ActivityChannelResult {
  channelStat: ChannelStat;
  localUserStats: Record<string, UserStat>;
}

/** What the scans of one report share, and count together. */
export interface ActivityRun {
  client: Client;
  /** The period in words, as the log names it. */
  periodText: string;
  cutoffDate: Temporal.ZonedDateTime;
  eligibleChannelCount: number;
  processedChannelCount: number;
  totalFetchCount: number;
}

/** What has been read of a channel so far. */
interface ChannelHistory {
  allMessages: Message[];
  lastMessageId: string | null;
  fetchCount: number;
  consecutiveDuplicates: number;
  previousOldestId: string | null;
}

async function fetchMessagesWithOptionalLastId(
  client: Client,
  channelId: string,
  maxMessages: number = 10,
  lastId?: string,
) {
  const channel = client.channels.cache.find((ch) => ch.id === channelId) as
    | TextChannel
    | undefined;

  if (channel) {
    let allMessages = new Collection<string, Message>();

    // Initial fetch
    let messages = await channel.messages.fetch({
      limit: Math.min(100, maxMessages),
      before: lastId,
    });
    allMessages = allMessages.concat(messages);

    // Continue fetching if we need more messages
    while (allMessages.size < maxMessages && messages.size !== 0) {
      lastId = messages.last()?.id;
      if (!lastId) break;

      const additionalMessagesNeeded = maxMessages - allMessages.size;
      messages = await channel.messages.fetch({
        limit: Math.min(100, additionalMessagesNeeded),
        before: lastId,
      });

      allMessages = allMessages.concat(messages);
    }
    // If we fetched more than needed, trim the collection
    if (allMessages.size > maxMessages) {
      const trimmedCollection = new Collection<string, Message>();
      let count = 0;
      for (const [id, message] of allMessages) {
        if (count >= maxMessages) break;
        trimmedCollection.set(id, message);
        count++;
      }
      return trimmedCollection;
    }

    return allMessages;
  }
}

/** Whether Discord keeps answering with a batch that ends the same. */
function isStuck(
  history: ChannelHistory,
  oldestMessage: Message,
  logPrefix: string,
): boolean {
  if (history.previousOldestId !== oldestMessage.id) {
    history.consecutiveDuplicates = 0;
    history.previousOldestId = oldestMessage.id;
    return false;
  }
  history.consecutiveDuplicates++;
  console.log(
    `  ${logPrefix} [FETCH] WARNING: Got same oldest message ID as previous batch (duplicate #${history.consecutiveDuplicates})`,
  );
  if (history.consecutiveDuplicates < 3) return false;
  console.log(
    `  ${logPrefix} [FETCH] ERROR: Too many duplicate batches, stopping to prevent infinite loop`,
  );
  return true;
}

/** Whether the batch is the last one: older than the period, or not full. */
function isLastBatch(
  { cutoffDate, periodText }: ActivityRun,
  messagesArray: Message[],
  oldestMessageDateTime: Temporal.ZonedDateTime,
  logPrefix: string,
): boolean {
  if (
    TemporalHelpers.toEpochMs(oldestMessageDateTime) <
    TemporalHelpers.toEpochMs(cutoffDate)
  ) {
    console.log(
      `  ${logPrefix} [FETCH] Reached messages older than ${periodText} (${TemporalHelpers.format(oldestMessageDateTime, "yyyy-MM-dd")} < ${TemporalHelpers.format(cutoffDate, "yyyy-MM-dd")})`,
    );
    return true;
  }

  if (messagesArray.length < 100) {
    console.log(
      `  ${logPrefix} [FETCH] Retrieved only ${messagesArray.length} messages, channel history exhausted`,
    );
    return true;
  }
  return false;
}

/** Read the next batch into `history`. Returns whether more may follow. */
async function readBatch(
  run: ActivityRun,
  channel: TextChannel,
  history: ChannelHistory,
  logPrefix: string,
): Promise<boolean> {
  history.fetchCount++;
  run.totalFetchCount++;

  console.log(`  ${logPrefix} [FETCH] Fetching batch ${history.fetchCount}...`);

  const messages = await fetchMessagesWithOptionalLastId(
    run.client,
    channel.id,
    100,
    history.lastMessageId ? history.lastMessageId : undefined,
  );

  const messagesArray: Message[] = messages
    ? Array.from(messages.values())
    : [];

  if (messagesArray.length === 0) {
    console.log(`  ${logPrefix} [FETCH] No messages found, stopping fetch`);
    return false;
  }

  const oldestMessage = messagesArray[messagesArray.length - 1];
  const oldestMessageDateTime = TemporalHelpers.fromMillis(
    oldestMessage.createdTimestamp,
  );
  const newestMessage = messagesArray[0];
  const newestMessageDateTime = TemporalHelpers.fromMillis(
    newestMessage.createdTimestamp,
  );

  if (isStuck(history, oldestMessage, logPrefix)) return false;

  const newMessages = messagesArray.filter(
    (message: Message) =>
      !history.allMessages.some(
        (existingMsg: Message) => existingMsg.id === message.id,
      ),
  );

  if (newMessages.length === 0) {
    console.log(
      `  ${logPrefix} [FETCH] All messages in this batch are duplicates, stopping`,
    );
    return false;
  }

  history.allMessages = history.allMessages.concat(newMessages);

  console.log(
    `  ${logPrefix} [FETCH] Batch ${history.fetchCount}: ${messagesArray.length} messages (${newMessages.length} new)`,
  );
  console.log(
    `  ${logPrefix} [FETCH] Date range: ${TemporalHelpers.format(newestMessageDateTime, "yyyy-MM-dd HH:mm:ss")} to ${TemporalHelpers.format(oldestMessageDateTime, "yyyy-MM-dd HH:mm:ss")}`,
  );
  console.log(`  ${logPrefix} [FETCH] Oldest message ID: ${oldestMessage.id}`);

  if (isLastBatch(run, messagesArray, oldestMessageDateTime, logPrefix)) {
    return false;
  }

  history.lastMessageId = oldestMessage.id;

  console.log(
    `  ${logPrefix} [FETCH] Total unique messages collected: ${history.allMessages.length}`,
  );
  console.log(
    `  ${logPrefix} [FETCH] Next fetch will use before: ${history.lastMessageId}`,
  );
  return true;
}

/** The channel's messages, newest first, back to the start of the period. */
async function readHistory(
  run: ActivityRun,
  channel: TextChannel,
  logPrefix: string,
): Promise<Message[]> {
  const history: ChannelHistory = {
    allMessages: [],
    lastMessageId: null,
    fetchCount: 0,
    consecutiveDuplicates: 0,
    previousOldestId: null,
  };

  console.log(
    `  ${logPrefix} [FETCH] Starting message fetch for #${channel.name}...`,
  );
  while (await readBatch(run, channel, history, logPrefix)) {
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
  console.log(
    `  ${logPrefix} [FETCH] Total fetches for this channel: ${history.fetchCount}`,
  );
  return history.allMessages;
}

/** Those of the messages that are from the period. */
function withinPeriod(
  { cutoffDate, periodText }: ActivityRun,
  allMessages: Message[],
  logPrefix: string,
): Message[] {
  console.log(
    `  ${logPrefix} [PROCESS] Filtering messages from the last ${periodText}...`,
  );

  const messagesInPeriod = allMessages.filter(
    (message: Message) =>
      TemporalHelpers.toEpochMs(
        TemporalHelpers.fromMillis(message.createdTimestamp),
      ) > TemporalHelpers.toEpochMs(cutoffDate),
  );
  console.log(
    `  ${logPrefix} [PROCESS] Found ${messagesInPeriod.length} messages in the last ${periodText} (out of ${allMessages.length} total fetched)`,
  );
  return messagesInPeriod;
}

/** How much each author said, here only: the channels are read at once. */
function countUsers(
  messagesInPeriod: Message[],
  channelName: string,
): Record<string, UserStat> {
  const localUserStats: Record<string, UserStat> = {};
  messagesInPeriod.forEach((message: Message) => {
    const userId = message.author.id;
    const username = message.author.username;
    if (!localUserStats[userId]) {
      localUserStats[userId] = {
        username: username,
        totalMessages: 0,
        channels: new Set(),
      };
    }
    localUserStats[userId].totalMessages++;
    localUserStats[userId].channels.add(channelName);
  });
  return localUserStats;
}

/** The twenty who said the most. */
function topUsersOf(
  localUserStats: Record<string, UserStat>,
  logPrefix: string,
): ChannelStat["topUsers"] {
  const sortedUsers = Object.entries(localUserStats)
    .sort(([, a], [, b]) => b.totalMessages - a.totalMessages)
    .slice(0, 20)
    .map(([_userId, data]) => ({
      username: data.username,
      count: data.totalMessages,
    }));

  if (sortedUsers.length > 0) {
    console.log(`  ${logPrefix} [TOP USERS] Top contributors:`);
    sortedUsers.forEach((user, index: number) => {
      console.log(`    ${index + 1}. ${user.username}: ${user.count} messages`);
    });
  }
  return sortedUsers;
}

/** How often something is said, and when it last was. */
function activityOf(
  messagesInPeriod: Message[],
  periodText: string,
  logPrefix: string,
): Pick<ChannelStat, "averageMessagesPerDay" | "lastMessageDate"> {
  if (messagesInPeriod.length === 0) {
    console.log(
      `  ${logPrefix} [METRICS] No messages in the last ${periodText}`,
    );
    return { averageMessagesPerDay: 0, lastMessageDate: null };
  }
  const oldestRecentMessage = messagesInPeriod[messagesInPeriod.length - 1];
  const newestMessage = messagesInPeriod[0];
  const oldestDateTime = TemporalHelpers.fromMillis(
    oldestRecentMessage.createdTimestamp,
  );
  const newestDateTime = TemporalHelpers.fromMillis(
    newestMessage.createdTimestamp,
  );
  const daySpan = Math.max(
    1,
    TemporalHelpers.diffIn(newestDateTime, oldestDateTime, "days"),
  );

  const averageMessagesPerDay = messagesInPeriod.length / daySpan;
  const lastMessageDate = newestDateTime;

  console.log(
    `  ${logPrefix} [METRICS] Message span: ${daySpan.toFixed(1)} days`,
  );
  console.log(
    `  ${logPrefix} [METRICS] Average messages/day: ${averageMessagesPerDay.toFixed(2)}`,
  );
  console.log(
    `  ${logPrefix} [METRICS] Last message: ${TemporalHelpers.format(lastMessageDate, "yyyy-MM-dd HH:mm")}`,
  );
  return { averageMessagesPerDay, lastMessageDate };
}

/** Read and count one channel; null when it could not be read. */
export async function scanChannelActivity(
  run: ActivityRun,
  channel: TextChannel,
  channelIndex: number,
): Promise<ActivityChannelResult | null> {
  const { periodText, eligibleChannelCount } = run;
  const logPrefix = `[CH ${channelIndex}/${eligibleChannelCount}]`;
  console.log(
    `\n${logPrefix} Processing: #${channel.name} (Category: ${channel.parent?.name ?? "No Category"})`,
  );

  try {
    const allMessages = await readHistory(run, channel, logPrefix);
    const messagesInPeriod = withinPeriod(run, allMessages, logPrefix);

    const localUserStats = countUsers(messagesInPeriod, channel.name);
    const uniqueUserCount = Object.keys(localUserStats).length;
    console.log(
      `  ${logPrefix} [USERS] Found ${uniqueUserCount} unique users in the last ${periodText}`,
    );
    const topUsers = topUsersOf(localUserStats, logPrefix);
    const activity = activityOf(messagesInPeriod, periodText, logPrefix);

    run.processedChannelCount++;
    console.log(
      `  ${logPrefix} [COMPLETE] Successfully processed #${channel.name} (${run.processedChannelCount}/${eligibleChannelCount} done)`,
    );

    return {
      channelStat: {
        channel: channel,
        messageCount: messagesInPeriod.length,
        uniqueUsers: uniqueUserCount,
        topUsers,
        ...activity,
        categoryName: channel.parent ? channel.parent.name : "No Category",
      },
      localUserStats,
    };
  } catch (error: unknown) {
    console.error(
      `  ${logPrefix} [ERROR] Failed to fetch messages for channel ${channel.name}:`,
      errorMessage(error),
    );
    console.error(`  ${logPrefix} [ERROR] Stack trace:`, errorStack(error));
    run.processedChannelCount++;
    return null;
  }
}
