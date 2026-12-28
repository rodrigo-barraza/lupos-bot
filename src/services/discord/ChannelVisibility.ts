// ============================================================
// Channel Visibility — which channels a member (or @everyone) can read
// ============================================================
// Feeds GET /guild/visible-channels, which tools-service uses to keep
// archive-backed results (message search, stats) inside what the person
// Lupos is answering can see, and scopeStatsToRequester, which does the
// same for the whole-guild stats routes whose aggregates tools-service
// cannot filter after the fact. scopeStatsToEveryone is the same for the
// slash commands: their replies are public, so whoever asks, they cover
// only public channels. Reading history means ViewChannel AND
// ReadMessageHistory; threads inherit their parent's permissions.
//
// THE RULE: public is what the @everyone role can read. A role or a member
// denied a channel that @everyone reads does not make it private: that is
// how a server mutes or quarantines someone, and counting such channels as
// private would leave a server that does so without any statistics.
// ============================================================

import { ChannelType, PermissionFlagsBits } from "discord.js";
import type {
  AnyThreadChannel,
  Channel,
  Guild,
  GuildBasedChannel,
  GuildMember,
  GuildTextBasedChannel,
} from "discord.js";
import config from "#root/config.ts";
import {
  fetchMember,
  isSnowflake,
} from "#root/services/discord/AgentActionGuards.ts";
import {
  isDeletedThread,
  readDeletedThreadIds,
} from "#root/services/discord/DeletedThreads.ts";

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
export function holdsMessages(channel: GuildBasedChannel): boolean {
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

/** Whether `member` can read this channel or thread. */
export function canRead(
  channel: GuildTextBasedChannel,
  member: GuildMember,
): boolean {
  if (!channel.permissionsFor(member)?.has(READ_FLAGS)) return false;
  return (
    channel.type !== ChannelType.PrivateThread ||
    canSeePrivateThread(channel, member)
  );
}

/**
 * canRead, asking Discord about a private thread: the cache knows few of
 * the members. When it can't say, they can't.
 */
export async function isReader(
  channel: GuildTextBasedChannel,
  member: GuildMember,
): Promise<boolean> {
  if (canRead(channel, member)) return true;
  if (channel.type !== ChannelType.PrivateThread) return false;
  if (!channel.permissionsFor(member)?.has(READ_FLAGS)) return false;
  return channel.members.fetch(member.id).then(Boolean, () => false);
}

/**
 * `channelIds`: non-thread message channels where `member` — or, when
 * null, the @everyone role — has ViewChannel and ReadMessageHistory.
 * `threadIds`: cached threads (active, and archived ones in the cache)
 * whose parent is in `channelIds`, minus private threads the member is
 * not known to be in. A channel `isIncluded` turns down is left out with
 * its threads.
 */
export function computeVisibleChannels(
  guild: Guild,
  member: GuildMember | null,
  isIncluded: (channel: GuildBasedChannel) => boolean = () => true,
): VisibleChannels {
  const subject = member ?? guild.roles.everyone;

  const channelIds: string[] = [];
  const parents = new Map<string, GuildBasedChannel>();
  for (const channel of guild.channels.cache.values()) {
    if (!holdsMessages(channel) || !isIncluded(channel)) continue;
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
 * The channel a thread hangs under; null for any other channel, whose
 * parent is only the category it is listed in.
 */
export function threadParentId(channel: Channel): string | null {
  return channel.isThread() ? channel.parentId : null;
}

/**
 * Whether a channel, or the one a thread hangs under, is for adults only:
 * marked age-restricted, or the configured channel that never was marked.
 */
export function isAgeRestricted(channel: Channel | null | undefined): boolean {
  if (!channel || channel.isDMBased()) return false;
  const holder = channel.isThread() ? channel.parent : channel;
  if (!holder) return false;
  return (
    ("nsfw" in holder && holder.nsfw) ||
    holder.id === config.CHANNEL_ID_BOOTY_BAE
  );
}

/**
 * Whether @everyone can read this channel (THE RULE above). Threads answer
 * for their parent; a private thread, a DM and anything whose permissions
 * are unknown are not public.
 */
export function isPublic(channel: Channel | null | undefined): boolean {
  if (!channel || channel.isDMBased()) return false;
  if (channel.type === ChannelType.PrivateThread) return false;
  const holder = channel.isThread() ? channel.parent : channel;
  const everyone = holder?.guild.roles.everyone;
  if (!holder || !everyone) return false;
  return holder.permissionsFor(everyone)?.has(READ_FLAGS) ?? false;
}

/**
 * Whether this channel's messages may be repeated in any public channel:
 * they are public, not for adults only, and not from a deleted thread.
 */
export async function mayBeRepeated(
  channel: Channel | null | undefined,
): Promise<boolean> {
  if (!channel || !isPublic(channel) || isAgeRestricted(channel)) return false;
  return !(channel.isThread() && (await isDeletedThread(channel.id)));
}

/** Thread types whose readers are their parent channel's. */
const OPEN_THREAD_TYPES = [
  ChannelType.PublicThread,
  ChannelType.AnnouncementThread,
];

/** A condition on the archive's Messages. */
export type MessageFilter = Record<string, unknown>;

const notIn = (deletedThreadIds: string[]) => ({
  $not: [{ $in: ["$channelId", deletedThreadIds] }],
});

/**
 * The Messages in these channels and threads, or in the one `channelId`
 * names; null when that one is not among them. Archived threads have left
 * the cache, so they are recognised by the parent and type saved with each
 * message, and by not being deleted. That branch is an `$expr` on purpose:
 * MongoDB then checks it per document instead of also walking the
 * `channel.parentId` index over the whole history.
 */
function messagesIn(
  guild: Guild,
  { channelIds, threadIds }: VisibleChannels,
  deletedThreadIds: string[],
  channelId?: string,
): MessageFilter | null {
  const visible = [...channelIds, ...threadIds];
  const inArchivedThread = {
    $expr: {
      $and: [
        { $in: ["$channel.parentId", channelIds] },
        { $in: ["$channel.type", OPEN_THREAD_TYPES] },
        notIn(deletedThreadIds),
      ],
    },
  };
  if (!channelId) {
    return { $or: [{ channelId: { $in: visible } }, inArchivedThread] };
  }
  if (visible.includes(channelId)) return { channelId };
  if (guild.channels.cache.has(channelId)) return null;
  return { channelId, ...inArchivedThread };
}

/** The contract's wording (§3) for a channel outside the requester's view. */
export const HIDDEN_CHANNEL_ERROR =
  "Lupos can't look into a channel you can't see.";

interface Refusal {
  allowed: false;
  status: number;
  error: string;
}

/** What a requester can read; null stands for every channel. */
export type RequesterView =
  | { allowed: true; readable: VisibleChannels | null }
  | Refusal;

/**
 * The channels an answer for this requester may name, as discord.js knows
 * them: the set GET /guild/visible-channels returns, or every channel when
 * nobody is named (a caller outside a Discord conversation). A requester
 * who is not a member is a 404, as in visible-channels.
 */
export async function viewOfRequester(
  guild: Guild,
  requesterUserId: unknown,
): Promise<RequesterView> {
  if (
    requesterUserId === undefined ||
    requesterUserId === null ||
    requesterUserId === ""
  ) {
    return { allowed: true, readable: null };
  }
  if (!isSnowflake(requesterUserId)) {
    return {
      allowed: false,
      status: 400,
      error: "requesterUserId must be a Discord id",
    };
  }
  const member = await fetchMember(guild, requesterUserId);
  if (!member) {
    return {
      allowed: false,
      status: 404,
      error: "Requester is not a member of this guild",
    };
  }
  return { allowed: true, readable: computeVisibleChannels(guild, member) };
}

/** Whether an answer may name this channel. */
export function isInView(
  readable: VisibleChannels | null,
  channelId: string,
): boolean {
  if (!readable) return true;
  return (
    readable.channelIds.includes(channelId) ||
    readable.threadIds.includes(channelId)
  );
}

export type StatsChannelScope =
  | { allowed: true; filter: MessageFilter }
  | Refusal;

/**
 * The channel condition for a whole-guild stats query (word
 * frequencies, leaderboards, heatmaps, mentions, channel stats):
 *
 * - no requester: the explicit `channelId`, or every channel, but no
 *   deleted thread;
 * - with a requester: only channels and threads they can read, and the
 *   archived public threads under them. An explicit `channelId` they
 *   cannot read is refused (403).
 */
export async function scopeStatsToRequester(
  guild: Guild,
  requesterUserId: unknown,
  channelId: string | undefined,
): Promise<StatsChannelScope> {
  const view = await viewOfRequester(guild, requesterUserId);
  if (!view.allowed) return view;
  const deleted = await readDeletedThreadIds(guild.id);
  if (!view.readable) {
    const $expr = notIn(deleted);
    return {
      allowed: true,
      filter: channelId ? { channelId, $expr } : { $expr },
    };
  }
  const filter = messagesIn(guild, view.readable, deleted, channelId);
  return filter
    ? { allowed: true, filter }
    : { allowed: false, status: 403, error: HIDDEN_CHANNEL_ERROR };
}

export type PublicStatsScope =
  | { allowed: true; filter: MessageFilter }
  | { allowed: false; error: string };

export const NOT_PUBLIC_CHANNEL_ERROR =
  "Pick a channel everyone here can read: this answer is public.";
export const AGE_RESTRICTED_CHANNEL_ERROR =
  "That channel is age-restricted: ask in an age-restricted channel.";

/**
 * The Messages condition for statistics posted in public: `channelId` when
 * it is public, else every public channel. Age-restricted channels count
 * only when `channelId` names one and the answer lands in one, too.
 */
export async function scopeStatsToEveryone(
  {
    guild,
    channel: answeredIn,
  }: { guild: Guild | null; channel: Channel | null },
  channelId?: string,
): Promise<PublicStatsScope> {
  if (!guild) return { allowed: false, error: "This works only in a server." };
  const named = channelId ? guild.channels.cache.get(channelId) : null;
  const forAdults = isAgeRestricted(named);
  if (forAdults && !isAgeRestricted(answeredIn)) {
    return { allowed: false, error: AGE_RESTRICTED_CHANNEL_ERROR };
  }
  const visible = computeVisibleChannels(
    guild,
    null,
    (channel) => forAdults || !isAgeRestricted(channel),
  );
  const deleted = await readDeletedThreadIds(guild.id);
  const filter = messagesIn(guild, visible, deleted, channelId);
  return filter
    ? { allowed: true, filter }
    : { allowed: false, error: NOT_PUBLIC_CHANNEL_ERROR };
}
