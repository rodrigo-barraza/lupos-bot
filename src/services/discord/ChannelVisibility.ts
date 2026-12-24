// ============================================================
// Channel Visibility — which channels a member (or @everyone) can read
// ============================================================
// Feeds GET /guild/visible-channels, which tools-service uses to keep
// archive-backed results (message search, stats) inside what the person
// Lupos is answering can see, and scopeStatsToRequester, which does the
// same for the whole-guild stats routes whose aggregates tools-service
// cannot filter after the fact. scopeStatsToEveryone is the same for the
// slash commands: their replies are public, so whoever asks, they cover
// only what @everyone can read. Reading history means ViewChannel AND
// ReadMessageHistory; threads inherit their parent's permissions.
// ============================================================

import { ChannelType, PermissionFlagsBits } from "discord.js";
import type {
  AnyThreadChannel,
  Channel,
  Guild,
  GuildBasedChannel,
  GuildMember,
} from "discord.js";
import {
  fetchMember,
  isSnowflake,
} from "#root/services/discord/AgentActionGuards.ts";

export interface VisibleChannels {
  channelIds: string[];
  threadIds: string[];
}

const READ_FLAGS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.ReadMessageHistory,
];

/**
 * Channels that hold messages: text, announcement, voice/stage (text
 * chat), and forum/media (whose posts are threads under them — without
 * the parent listed, every post would read as invisible).
 */
function holdsMessages(channel: GuildBasedChannel): boolean {
  if (channel.isThread()) return false;
  return (
    channel.isTextBased() ||
    channel.type === ChannelType.GuildForum ||
    channel.type === ChannelType.GuildMedia
  );
}

/**
 * A private thread is not visible through its parent alone: only its
 * members (as far as the cache knows) and thread managers see it. With
 * no member (the @everyone view) it is never visible.
 */
function canSeePrivateThread(
  thread: AnyThreadChannel,
  member: GuildMember | null,
): boolean {
  if (!member) return false;
  if (thread.members.cache.has(member.id)) return true;
  return (
    thread.permissionsFor(member)?.has(PermissionFlagsBits.ManageThreads) ??
    false
  );
}

/**
 * `channelIds`: non-thread message channels where `member` — or, when
 * null, the @everyone role — has ViewChannel and ReadMessageHistory.
 * `threadIds`: cached threads (active, and archived ones in the cache)
 * whose parent is in `channelIds`, minus private threads the member is
 * not known to be in.
 */
export function computeVisibleChannels(
  guild: Guild,
  member: GuildMember | null,
): VisibleChannels {
  const subject = member ?? guild.roles.everyone;

  const channelIds: string[] = [];
  const parents = new Map<string, GuildBasedChannel>();
  for (const channel of guild.channels.cache.values()) {
    if (!holdsMessages(channel)) continue;
    if (!channel.permissionsFor(subject)?.has(READ_FLAGS)) continue;
    channelIds.push(channel.id);
    parents.set(channel.id, channel);
  }

  // Threads live in guild.channels.cache and in their parent's
  // threads.cache; union both so a thread only one of them knows about
  // still counts.
  const threads = new Map<string, AnyThreadChannel>();
  for (const channel of guild.channels.cache.values()) {
    if (channel.isThread()) threads.set(channel.id, channel);
  }
  for (const parent of parents.values()) {
    const threadCache = (
      parent as { threads?: { cache?: Map<string, AnyThreadChannel> } }
    ).threads?.cache;
    for (const thread of threadCache?.values() ?? []) {
      threads.set(thread.id, thread);
    }
  }

  const threadIds: string[] = [];
  for (const thread of threads.values()) {
    if (!thread.parentId || !parents.has(thread.parentId)) continue;
    if (
      thread.type === ChannelType.PrivateThread &&
      !canSeePrivateThread(thread, member)
    ) {
      continue;
    }
    threadIds.push(thread.id);
  }

  return { channelIds, threadIds };
}

/**
 * Whether @everyone can read this channel's messages, so that they may be
 * repeated in public. Threads answer for their parent; a private thread,
 * a DM and anything whose permissions are unknown are not public.
 */
export function isReadableByEveryone(
  channel: Channel | null | undefined,
): boolean {
  if (!channel || channel.isDMBased()) return false;
  if (channel.type === ChannelType.PrivateThread) return false;
  const holder = channel.isThread() ? channel.parent : channel;
  const everyone = holder?.guild.roles.everyone;
  if (!holder || !everyone) return false;
  return holder.permissionsFor(everyone)?.has(READ_FLAGS) ?? false;
}

/** The contract's wording (§3) for a channel outside the requester's view. */
export const HIDDEN_CHANNEL_ERROR =
  "Lupos can't look into a channel you can't see.";

/** The Messages `channelId` condition a stats query runs under. */
export type ChannelFilter = string | { $in: string[] } | null;

export type StatsChannelScope =
  | { allowed: true; channelFilter: ChannelFilter }
  | { allowed: false; status: number; error: string };

/**
 * The channel condition for a whole-guild stats query (word
 * frequencies, leaderboards, heatmaps, mentions, channel stats):
 *
 * - no requester (a caller outside a Discord conversation): as before —
 *   the explicit `channelId`, or no condition at all;
 * - with a requester: only channels and threads they can read (the same
 *   set GET /guild/visible-channels returns). An explicit `channelId`
 *   outside that set is refused (403); a requester who is not a member
 *   is a 404, as in visible-channels.
 */
export async function scopeStatsToRequester(
  guild: Guild,
  requesterUserId: unknown,
  channelId: string | undefined,
): Promise<StatsChannelScope> {
  if (requesterUserId === undefined || requesterUserId === null || requesterUserId === "") {
    return { allowed: true, channelFilter: channelId || null };
  }
  if (!isSnowflake(requesterUserId)) {
    return { allowed: false, status: 400, error: "requesterUserId must be a Discord id" };
  }
  const member = await fetchMember(guild, requesterUserId);
  if (!member) {
    return { allowed: false, status: 404, error: "Requester is not a member of this guild" };
  }
  const { channelIds, threadIds } = computeVisibleChannels(guild, member);
  const visible = [...channelIds, ...threadIds];
  if (channelId) {
    return visible.includes(channelId)
      ? { allowed: true, channelFilter: channelId }
      : { allowed: false, status: 403, error: HIDDEN_CHANNEL_ERROR };
  }
  return { allowed: true, channelFilter: { $in: visible } };
}

export type PublicStatsScope =
  | { allowed: true; filter: Record<string, unknown> }
  | { allowed: false; error: string };

export const NOT_PUBLIC_CHANNEL_ERROR =
  "Pick a channel everyone here can read: this answer is public.";

/** Thread types whose readers are their parent channel's. */
const OPEN_THREAD_TYPES = [
  ChannelType.PublicThread,
  ChannelType.AnnouncementThread,
];

/**
 * The Messages condition for statistics posted in public: `channelId` when
 * @everyone can read it, else everything @everyone can read. Archived
 * threads have left the cache, so they are recognised by the parent and
 * type saved with each message. That branch is an `$expr` on purpose:
 * MongoDB then checks it per document instead of also walking the
 * `channel.parentId` index over the whole history.
 */
export function scopeStatsToEveryone(
  guild: Guild | null,
  channelId?: string,
): PublicStatsScope {
  if (!guild) return { allowed: false, error: "This works only in a server." };
  const { channelIds, threadIds } = computeVisibleChannels(guild, null);
  const visible = [...channelIds, ...threadIds];
  if (channelId) {
    return visible.includes(channelId)
      ? { allowed: true, filter: { channelId } }
      : { allowed: false, error: NOT_PUBLIC_CHANNEL_ERROR };
  }
  const inOpenThread = {
    $and: [
      { $in: ["$channel.parentId", channelIds] },
      { $in: ["$channel.type", OPEN_THREAD_TYPES] },
    ],
  };
  return {
    allowed: true,
    filter: { $or: [{ channelId: { $in: visible } }, { $expr: inOpenThread }] },
  };
}
