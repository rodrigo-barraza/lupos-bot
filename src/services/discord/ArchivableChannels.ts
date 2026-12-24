// ============================================================
// ArchivableChannels — which channels the archive reads, and may read
// ============================================================
// Channels, active threads and archived ones, and the difference between a
// channel that says nothing and one that is closed to the bot.
// ============================================================

import { ChannelType, Collection, PermissionFlagsBits } from "discord.js";
import type {
  AnyThreadChannel,
  Guild,
  GuildBasedChannel,
  GuildTextBasedChannel,
} from "discord.js";
import { holdsMessages } from "#root/services/discord/ChannelVisibility.ts";
import { errorMessage } from "#root/services/discord/errors.ts";

/** Parents whose threads hold messages: text, announcement, forum, media. */
const THREAD_PARENT_TYPES = new Set([
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.GuildForum,
  ChannelType.GuildMedia,
]);

/** A server's oldest channel can have the id of the server itself. */
export const GUILD_PREFIX = "guild-";

/**
 * Hears of a list of threads that could not be read but may be later. When
 * Discord refused it although the bot should see it, `refusedPlace` is the
 * id of its channel, or GUILD_PREFIX and the id of its server.
 */
type OnUnlisted = (refusedPlace: string | null) => void;

/** Whether Discord refused access; asking again at once gets the same answer. */
export function isAccessRefused(error: unknown): boolean {
  return (error as { status?: number } | null)?.status === 403;
}

/** What Discord wants before it hands out what was said in a channel. */
export function historyPermissions(channel: GuildBasedChannel): bigint[] {
  return [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.ReadMessageHistory,
    ...(channel.isVoiceBased() ? [PermissionFlagsBits.Connect] : []),
  ];
}

const loggedUnreadable = new Set<string>();

/**
 * Whether the bot may read what was said here. Without the permission
 * Discord answers with an empty history, not with an error, so it has to be
 * checked first. A channel closed to the bot is named once in the log.
 */
export function canReadHistory(channel: GuildBasedChannel): boolean {
  // Null when the bot or a thread's parent is not cached: the read will tell.
  const permissions = channel.permissionsFor(channel.client.user);
  const readable = permissions?.has(historyPermissions(channel)) ?? true;
  if (readable) {
    loggedUnreadable.delete(channel.id);
  } else if (!loggedUnreadable.has(channel.id)) {
    loggedUnreadable.add(channel.id);
    console.warn(
      `[CHANNELS] #${channel.name} (${channel.id}) is closed to the bot: its history is not archived`,
    );
  }
  return readable;
}

/**
 * The channels of a server whose history is closed to the bot. Threads open
 * and close with their channel.
 */
export function closedChannelIds(guild: Guild): string[] {
  return [...guild.channels.cache.values()]
    .filter((channel) => holdsMessages(channel) && !canReadHistory(channel))
    .map(({ id }) => id);
}

/**
 * Every guild channel whose messages the live archive keeps: text-based
 * channels (text, announcement, voice and stage chat) and threads, active
 * and archived. Archived threads are walked newest first and stop at
 * `since`, since a thread archived before it has no message after it.
 * `onlyId` limits it to one channel and its threads. With GUILD_PREFIX it
 * is there for the server's list of active threads: while Discord refuses
 * that, the archived ones are not asked for.
 */
export async function archivableChannels(
  guild: Guild,
  since: Date | null,
  onUnlisted: OnUnlisted = () => {},
  onlyId: string | null = null,
): Promise<Collection<string, GuildTextBasedChannel>> {
  const isForGuild = onlyId?.startsWith(GUILD_PREFIX);
  const channels = new Collection<string, GuildTextBasedChannel>();
  for (const channel of guild.channels.cache.values()) {
    // Threads the cache holds count even when the active fetch below fails.
    if (channel.isTextBased()) channels.set(channel.id, channel);
  }
  try {
    const active = await guild.channels.fetchActiveThreads();
    for (const thread of active.threads.values()) {
      channels.set(thread.id, thread);
    }
  } catch (error: unknown) {
    console.warn(
      `[CHANNELS] Active threads of ${guild.name} not listed: ${errorMessage(error)}`,
    );
    onUnlisted(isAccessRefused(error) ? GUILD_PREFIX + guild.id : null);
    if (isForGuild) return channels;
  }
  for (const parent of guild.channels.cache.values()) {
    if (!THREAD_PARENT_TYPES.has(parent.type) || !("threads" in parent)) {
      continue;
    }
    if (onlyId && !isForGuild && parent.id !== onlyId) continue;
    for (const thread of await archivedThreads(parent, since, onUnlisted)) {
      channels.set(thread.id, thread);
    }
  }
  if (!onlyId || isForGuild) return channels;
  return channels.filter(
    ({ id, parentId }) => id === onlyId || parentId === onlyId,
  );
}

const canManage = (channel: GuildBasedChannel) =>
  channel
    .permissionsFor(channel.client.user)
    ?.has([PermissionFlagsBits.ManageThreads]) ?? false;

/**
 * A parent's archived threads archived at or after `since`. Public threads,
 * and private ones listed whole (fetchAll, which needs Manage Threads), come
 * newest archive first, so the walk stops at `since`. Without Manage
 * Threads only the joined private threads are listed, ordered by thread id,
 * so every page is read and each thread filtered alone. Forum and media
 * channels hold no private threads.
 */
async function archivedThreads(
  parent: Extract<GuildBasedChannel, { threads: unknown }>,
  since: Date | null,
  onUnlisted: OnUnlisted,
): Promise<AnyThreadChannel[]> {
  const isRecent = (thread: AnyThreadChannel) =>
    !since || (thread.archiveTimestamp ?? Date.now()) >= since.getTime();
  const listings: { type: "public" | "private"; fetchAll: boolean }[] = [
    { type: "public", fetchAll: false },
  ];
  if (
    parent.type === ChannelType.GuildText ||
    parent.type === ChannelType.GuildAnnouncement
  ) {
    listings.push({ type: "private", fetchAll: true });
  }
  const found: AnyThreadChannel[] = [];
  for (let index = 0; index < listings.length; index++) {
    const { type, fetchAll } = listings[index];
    const byArchiveTime = type === "public" || fetchAll;
    let before: AnyThreadChannel | undefined;
    try {
      for (;;) {
        const page = await parent.threads.fetchArchived({
          type,
          fetchAll,
          before,
          limit: 100,
        });
        const threads = [...page.threads.values()] as AnyThreadChannel[];
        found.push(...threads.filter(isRecent));
        const reachedSince =
          byArchiveTime && threads.some((thread) => !isRecent(thread));
        const last = threads.at(-1);
        if (!page.hasMore || reachedSince || !last || last.id === before?.id) {
          break;
        }
        before = last;
      }
    } catch (error: unknown) {
      if (!isAccessRefused(error)) onUnlisted(null);
      // Every list of a closed channel is refused, and the whole private one
      // also without Manage Threads: no other refusal is meant to last.
      else if (canReadHistory(parent) && (!fetchAll || canManage(parent))) {
        onUnlisted(parent.id);
      }
      if (type === "private" && fetchAll) {
        // Without Manage Threads only joined private threads can be listed.
        console.warn(
          `[CHANNELS] Private threads of #${parent.name} not listed whole (${errorMessage(error)}): listing joined ones`,
        );
        listings.push({ type: "private", fetchAll: false });
        continue;
      }
      console.warn(
        `[CHANNELS] Archived ${type} threads of #${parent.name} not listed: ${errorMessage(error)}`,
      );
    }
  }
  return found;
}
