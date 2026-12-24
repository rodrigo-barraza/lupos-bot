// ============================================================
// DeletedThreadWatch — notices that a thread was deleted
// ============================================================
// Discord reports the thread, not each message in it, and only to a bot
// that is connected. After every new session the archive's threads that
// Discord no longer lists are looked up one by one, and so are the channels
// that #highlights shows something from.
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
import { listShownChannels } from "#root/services/discord/HighlightPosts.ts";
import { archivableChannels } from "#root/services/discord/ArchivableChannels.ts";
import ReactionHighlights from "#root/services/discord/ReactionHighlights.ts";

/** Slow enough to leave Discord's rate limits to the members' requests. */
export const ASK_EVERY_MS = 2000;

interface Unlisted {
  id: string;
  isThread: boolean;
}

/** Threads in the archive, and channels behind cards, not on Discord's lists. */
async function findUnlisted(guild: Guild): Promise<Unlisted[]> {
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
  const shown = await listShownChannels(guildId);
  const wanted = new Set([...threads, ...shown.filter((id) => !known.has(id))]);
  if (wanted.size === 0) return [];
  const listed = await archivableChannels(guild, null);
  return [...wanted]
    .filter((id) => !listed.has(id))
    .map((id) => ({ id, isThread: threads.includes(id) }));
}

/**
 * Whether Discord knows no such channel or thread. No access, or no answer,
 * says nothing about it: it is asked for again after the next start.
 */
async function isGone(client: Client, channelId: string): Promise<boolean> {
  try {
    await client.rest.get(Routes.channel(channelId));
    return false;
  } catch (error: unknown) {
    return (
      error instanceof DiscordAPIError &&
      error.code === RESTJSONErrorCodes.UnknownChannel
    );
  }
}

/**
 * The cards come first: a thread that is recorded is not looked up again,
 * so nothing would find the ones that still show it.
 */
async function settleThread(
  client: Client,
  guildId: string,
  threadId: string,
): Promise<void> {
  await ReactionHighlights.withdraw(client, "channel", [threadId]);
  await recordDeletedThread(guildId, threadId);
}

async function settleMissedDeletions(client: Client): Promise<void> {
  for (const guild of client.guilds.cache.values()) {
    // Discord lists no channels of a server that is down on its side.
    if (!guild.available) continue;
    const unlisted = await findUnlisted(guild);
    let gone = 0;
    for (const { id, isThread } of unlisted) {
      await sleep(ASK_EVERY_MS);
      if (!(await isGone(client, id))) continue;
      if (isThread) await settleThread(client, guild.id, id);
      else await ReactionHighlights.withdraw(client, "channel", [id]);
      gone++;
    }
    if (unlisted.length === 0) continue;
    console.log(
      `[DeletedThreadWatch] ${gone} of ${unlisted.length} unlisted thread(s) and channel(s) were deleted while the bot was away`,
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
      settleThread(client, data.guild_id, data.id),
    );
  });

  // Ready again means a session started over, and Discord does not repeat
  // what happened in between. One that comes while the last is looked into
  // is looked into after it, for its lists are older.
  let looking = false;
  let lookAgain = false;
  const lookUntilSettled = async () => {
    while (lookAgain) {
      lookAgain = false;
      // A look that fails is logged there, and does not cost the next one.
      await runEventHandler("missedThreadDeletions", () =>
        settleMissedDeletions(client),
      );
    }
  };
  client.on(Events.ShardReady, () => {
    lookAgain = true;
    if (looking) return;
    looking = true;
    void lookUntilSettled().finally(() => (looking = false));
  });
}

export default { listen };
