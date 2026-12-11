// ============================================================
// ChannelRecap — "Lupos, what did I miss in #politics?"
// ============================================================
// Behind the catch_up_discord_channel tool (tools-service → GET
// /guild/channel-recap). Reads a channel's recent messages live from
// Discord — since the requester last spoke there, or the last N hours —
// and hands them to the agent oldest first, each with its jump link, so
// he can recap them in his own voice. Only a channel the requester can
// read (ViewChannel + ReadMessageHistory, ChannelVisibility); nothing is
// kept.
// ============================================================

import type {
  Client,
  Collection,
  Guild,
  GuildMember,
  Message,
  TextBasedChannel,
} from "discord.js";

import {
  fetchMember,
  isSnowflake,
} from "#root/services/discord/AgentActionGuards.ts";
import {
  HIDDEN_CHANNEL_ERROR,
  computeVisibleChannels,
} from "#root/services/discord/ChannelVisibility.ts";
import utilities from "#root/utilities.ts";

export const RECAP_LIMITS = {
  /** Messages read at most (three pages of Discord's 100). */
  maxMessages: 300,
  /** Window when neither hours nor a last message of theirs gives one. */
  defaultHours: 12,
  maxHours: 72,
  /** Their own messages this fresh are the ask, not where they left off. */
  ownAskGraceMs: 10 * 60_000,
  contentMaxCharacters: 400,
} as const;

export interface RecapQuery {
  guildId: unknown;
  channelId: unknown;
  requesterUserId: unknown;
  hours?: unknown;
  sinceMyLastMessage?: unknown;
  scopeGuildId?: unknown;
}

export interface RecapResponse {
  status: number;
  body: Record<string, unknown>;
}

const refuse = (status: number, error: string): RecapResponse => ({
  status,
  body: { error },
});

/** The requested hours, clamped; null when none was asked. */
export function recapHours(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  const hours = Number(value);
  if (!Number.isFinite(hours) || hours <= 0) return null;
  return Math.min(hours, RECAP_LIMITS.maxHours);
}

function canRead(guild: Guild, member: GuildMember, channelId: string) {
  const { channelIds, threadIds } = computeVisibleChannels(guild, member);
  return channelIds.includes(channelId) || threadIds.includes(channelId);
}

/** Up to maxMessages, newest first, stopping once older than `floorMs`. */
async function readBack(
  channel: TextBasedChannel,
  floorMs: number,
): Promise<{ messages: Message[]; reachedFloor: boolean }> {
  const messages: Message[] = [];
  let before: string | undefined;
  while (messages.length < RECAP_LIMITS.maxMessages) {
    const page: Collection<string, Message> = await channel.messages.fetch({
      limit: 100,
      ...(before && { before }),
    });
    if (!page.size) return { messages, reachedFloor: true };
    for (const message of page.values()) {
      if (message.createdTimestamp < floorMs) {
        return { messages, reachedFloor: true };
      }
      messages.push(message);
      if (messages.length >= RECAP_LIMITS.maxMessages) break;
    }
    before = page.lastKey();
  }
  return { messages, reachedFloor: false };
}

/** Where the requester left off: their newest message that isn't the ask. */
export function whereTheyLeftOff(
  newestFirst: Message[],
  requesterId: string,
  nowMs: number,
): Message | null {
  return (
    newestFirst.find(
      (message) =>
        message.author?.id === requesterId &&
        nowMs - message.createdTimestamp > RECAP_LIMITS.ownAskGraceMs,
    ) ?? null
  );
}

function clip(text: string): string {
  const characters = Array.from(text);
  return characters.length > RECAP_LIMITS.contentMaxCharacters
    ? `${characters.slice(0, RECAP_LIMITS.contentMaxCharacters).join("")}…`
    : text;
}

/** One message as the recap lists it. */
export function recapLine(message: Message) {
  const reactions = utilities.formatReactions(
    message.reactions?.cache,
    "inline",
  );
  return {
    id: message.id,
    time: new Date(message.createdTimestamp).toISOString(),
    author: message.member?.displayName ?? message.author?.username,
    authorId: message.author?.id,
    ...(message.author?.bot && { bot: true }),
    content: clip(message.cleanContent ?? message.content ?? ""),
    ...(message.reference?.messageId && {
      replyTo: message.reference.messageId,
    }),
    ...(message.attachments?.size && {
      attachments: message.attachments.size,
    }),
    ...(reactions && { reactions }),
    url: message.url,
  };
}

export async function channelRecap(
  client: Client,
  query: RecapQuery,
  nowMs = Date.now(),
): Promise<RecapResponse> {
  const { guildId, channelId, requesterUserId } = query;
  if (!isSnowflake(guildId))
    return refuse(400, "guildId must be a Discord id.");
  if (!isSnowflake(channelId)) {
    return refuse(400, "channelId must be a Discord id.");
  }
  if (!isSnowflake(requesterUserId)) {
    return refuse(403, "A catch-up is only for someone in the conversation.");
  }
  if (query.scopeGuildId && query.scopeGuildId !== guildId) {
    return refuse(
      403,
      "Lupos can only read the server this conversation is in.",
    );
  }
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return refuse(404, "Guild not found.");
  const member = await fetchMember(guild, requesterUserId);
  if (!member) return refuse(404, "Member not found in this guild.");
  const channel =
    guild.channels.cache.get(channelId) ??
    (await guild.channels.fetch(channelId).catch(() => null));
  if (!channel?.isTextBased()) return refuse(404, "Channel not found.");
  if (!canRead(guild, member, channel.id)) {
    return refuse(403, HIDDEN_CHANNEL_ERROR);
  }

  const hours = recapHours(query.hours);
  const sinceLast =
    hours === null && String(query.sinceMyLastMessage ?? "true") !== "false";
  const floorMs = nowMs - (hours ?? RECAP_LIMITS.maxHours) * 3_600_000;
  const { messages, reachedFloor } = await readBack(channel, floorMs);

  let fromMs =
    hours === null ? nowMs - RECAP_LIMITS.defaultHours * 3_600_000 : floorMs;
  let leftOff: Message | null = null;
  if (sinceLast) {
    leftOff = whereTheyLeftOff(messages, member.id, nowMs);
    if (leftOff) fromMs = leftOff.createdTimestamp;
  }
  const missed = messages
    .filter((message) => message.createdTimestamp > fromMs && !message.system)
    .reverse();

  return {
    status: 200,
    body: {
      channel: { id: channel.id, name: channel.name },
      from: new Date(fromMs).toISOString(),
      to: new Date(nowMs).toISOString(),
      ...(leftOff && {
        sinceYourLastMessage: {
          id: leftOff.id,
          time: new Date(leftOff.createdTimestamp).toISOString(),
          url: leftOff.url,
        },
      }),
      count: missed.length,
      // Older messages exist inside the window that weren't read.
      truncated: !reachedFloor && messages.length >= RECAP_LIMITS.maxMessages,
      messages: missed.map(recapLine),
    },
  };
}
