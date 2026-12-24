// ============================================================
// DeletedThreadWatch — notices that a thread was deleted
// ============================================================
// Discord reports the thread, not each message in it, and only to a bot
// that is connected. After every new session the archive's threads that
// Discord no longer lists are looked up one by one.
// ============================================================

import {
  Constants,
  DiscordAPIError,
  Events,
  GatewayDispatchEvents,
  RESTJSONErrorCodes,
  Routes,
} from "discord.js";
import type { Client, GatewayDispatchPayload, Guild } from "discord.js";
import { sleep } from "@rodrigo-barraza/utilities-library";
import { runEventHandler } from "#root/services/DiscordUtilityService.ts";
import MongoService from "#root/services/MongoService.ts";
import {
  readDeletedThreadIds,
  recordDeletedThread,
} from "#root/services/discord/DeletedThreads.ts";
import { archivableChannels } from "#root/services/discord/MessageArchive.ts";

/** Slow enough to leave Discord's rate limits to the members' requests. */
export const ASK_EVERY_MS = 2000;

/** The threads the archive holds that Discord does not list. */
async function findUnlistedThreads(guild: Guild): Promise<string[]> {
  const messages = MongoService.getDb("local").collection("Messages");
  const guildId = guild.id;
  // Answered from the index on guildId, channelId and createdTimestamp.
  const archived: string[] = await messages.distinct("channelId", { guildId });
  const known = new Set([
    ...guild.channels.cache.keys(),
    ...(await readDeletedThreadIds(guildId)),
  ]);

  const threads: string[] = [];
  for (const channelId of archived.filter((id) => !known.has(id))) {
    const newest = await messages.findOne(
      { guildId, channelId },
      {
        projection: { _id: 0, "channel.type": 1 },
        sort: { createdTimestamp: -1 },
      },
    );
    const isThread = Constants.ThreadChannelTypes.includes(
      newest?.channel?.type,
    );
    if (isThread) threads.push(channelId);
  }
  if (threads.length === 0) return [];
  const listed = await archivableChannels(guild, null);
  return threads.filter((threadId) => !listed.has(threadId));
}

/**
 * Whether Discord knows no such channel. No access, or no answer, says
 * nothing about the thread: it is asked for again after the next start.
 */
async function isGone(client: Client, threadId: string): Promise<boolean> {
  try {
    await client.rest.get(Routes.channel(threadId));
    return false;
  } catch (error: unknown) {
    return (
      error instanceof DiscordAPIError &&
      error.code === RESTJSONErrorCodes.UnknownChannel
    );
  }
}

async function recordMissedDeletions(client: Client): Promise<void> {
  for (const guild of client.guilds.cache.values()) {
    // Discord lists no channels of a server that is down on its side.
    if (!guild.available) continue;
    const unlisted = await findUnlistedThreads(guild);
    let gone = 0;
    for (const threadId of unlisted) {
      await sleep(ASK_EVERY_MS);
      if (!(await isGone(client, threadId))) continue;
      await recordDeletedThread(guild.id, threadId);
      gone++;
    }
    if (unlisted.length === 0) continue;
    console.log(
      `[DeletedThreadWatch] ${gone} of ${unlisted.length} unlisted thread(s) were deleted while the bot was away`,
    );
  }
}

/**
 * Hears of deletions from the gateway itself: discord.js passes on only
 * the threads in its cache, which an archived one has left.
 */
function listen(client: Client) {
  client.on(Events.Raw, ({ t: type, d: data }: GatewayDispatchPayload) => {
    if (type !== GatewayDispatchEvents.ThreadDelete) return;
    void runEventHandler("threadDelete", () =>
      recordDeletedThread(data.guild_id, data.id),
    );
  });

  // Ready again means a session started over, and Discord does not repeat
  // what happened in between.
  let looking = false;
  client.on(Events.ShardReady, () => {
    if (looking) return;
    looking = true;
    void runEventHandler("missedThreadDeletions", () =>
      recordMissedDeletions(client),
    ).finally(() => (looking = false));
  });
}

export default { listen };
