import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import utilities from "#root/utilities.ts";
import { RoleHolders } from "#root/jobs/guildRoles.ts";
import { runEvery } from "#root/jobs/schedule.ts";
import { Events, RESTJSONErrorCodes } from "discord.js";
import type {
  Client,
  Guild,
  Message,
  MessageReaction,
  TextChannel,
} from "discord.js";
import type { MongoClient } from "mongodb";

const { consoleLog } = utilities;

interface ActivityRoleJobConfig {
  client: Client;
  mongo?: MongoClient;
  primaryChannelId: string;
  roleIdYapper: string;
  roleIdReactor: string;
  periodMinutes: number;
  intervalMinutes?: number;
}

const MESSAGES_PER_PAGE = 100;
/** Far above the busiest hour; keeps a raid from paging without end. */
const MAX_PAGES = 10;

/** Discord's answers for a reaction whose emoji or message is gone. */
const GONE_REACTION_CODES = new Set<unknown>([
  RESTJSONErrorCodes.UnknownMessage,
  RESTJSONErrorCodes.UnknownEmoji,
]);

/** Who wears each activity role, by role id. */
const holdersByRole = new Map<string, RoleHolders>();

/**
 * Who reacted, as last read from Discord: message id → emoji → the count at
 * the time and the people behind it. Every message carries its counts, so
 * only a reaction whose count moved is read again. A removal drops the
 * message's entry (forgetReactions), because one person removing and
 * another adding leaves the count as it was.
 */
const knownReactors = new Map<
  string,
  Map<string, { count: number; userIds: string[] }>
>();

function forgetReactions(messageId: string) {
  knownReactors.delete(messageId);
}

function holdersOf(roleId: string): RoleHolders {
  let holders = holdersByRole.get(roleId);
  if (!holders) {
    holders = new RoleHolders(roleId);
    holdersByRole.set(roleId, holders);
  }
  return holders;
}

/** The channel's messages newer than `sinceMs`, newest first. */
async function fetchMessagesSince(
  channel: TextChannel,
  sinceMs: number,
): Promise<Message[]> {
  const messages: Message[] = [];
  let before: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const batch = await channel.messages.fetch({
      limit: MESSAGES_PER_PAGE,
      ...(before ? { before } : {}),
    });
    const recent = [...batch.values()].filter(
      (message) => message.createdTimestamp > sinceMs,
    );
    messages.push(...recent);
    // An older message on the page means everything after it is older too.
    if (batch.size < MESSAGES_PER_PAGE || recent.length < batch.size) break;
    before = recent[recent.length - 1].id;
  }
  return messages;
}

/** The people (not bots) behind one reaction. */
async function readReactors(reaction: MessageReaction): Promise<string[]> {
  try {
    const users = await reaction.users.fetch();
    return [...users.values()].filter((user) => !user.bot).map((user) => user.id);
  } catch (error: unknown) {
    if (GONE_REACTION_CODES.has((error as { code?: unknown })?.code)) return [];
    throw error;
  }
}

/** One entry per reaction anyone put on these messages: who put it there. */
async function collectReactors(messages: Message[]): Promise<string[]> {
  const messageIds = new Set(messages.map((message) => message.id));
  for (const messageId of knownReactors.keys()) {
    if (!messageIds.has(messageId)) forgetReactions(messageId);
  }

  const reactorIds: string[] = [];
  for (const message of messages) {
    for (const reaction of message.reactions.cache.values()) {
      const emoji = reaction.emoji.identifier;
      let known = knownReactors.get(message.id)?.get(emoji);
      if (known?.count !== reaction.count) {
        known = {
          count: reaction.count,
          userIds: await readReactors(reaction),
        };
        const byEmoji = knownReactors.get(message.id) ?? new Map();
        byEmoji.set(emoji, known);
        knownReactors.set(message.id, byEmoji);
      }
      reactorIds.push(...known.userIds);
    }
  }
  return reactorIds;
}

/**
 * Whoever appears most often. A current holder keeps a tie; otherwise it
 * goes to the tied person who appears first.
 */
export function pickTop(
  userIds: string[],
  currentHolders: ReadonlySet<string>,
): string | undefined {
  const counts = new Map<string, number>();
  for (const userId of userIds) {
    counts.set(userId, (counts.get(userId) ?? 0) + 1);
  }
  const most = Math.max(0, ...counts.values());
  const tied = [...counts.keys()].filter((id) => counts.get(id) === most);
  return tied.find((userId) => currentHolders.has(userId)) ?? tied[0];
}

/** Give the role to the top person and take it from everyone else. */
async function passRole(guild: Guild, roleId: string, userIds: string[]) {
  const holders = holdersOf(roleId);
  const current = await holders.current(guild);
  const top = pickTop(userIds, current);
  if (!top) return;

  if (!current.has(top)) {
    // Not reachable, or no longer in the server: the role stays put.
    if ((await holders.add(guild, top)) !== "done") return;
    const user = guild.client.users.cache.get(top);
    const name = user
      ? utilities.getCombinedNamesFromUserOrMember({ user })
      : top;
    consoleLog(
      "=",
      `${name} has been given the role ${guild.roles.cache.get(roleId)?.name}`,
    );
  }
  for (const userId of current) {
    if (userId !== top) await holders.remove(guild, userId);
  }
}

export async function assignActivityRoles({
  client,
  primaryChannelId,
  roleIdYapper,
  roleIdReactor,
  periodMinutes,
}: ActivityRoleJobConfig): Promise<void> {
  const channel = DiscordUtilityService.getChannelById(
    client,
    primaryChannelId,
  ) as TextChannel | undefined;
  if (!channel) return;
  const guild = channel.guild;
  if (!guild.roles.cache.has(roleIdYapper)) return;
  if (!guild.roles.cache.has(roleIdReactor)) return;

  // Asked before anything can end the run early, so both roles share the
  // member list the other jobs read at startup.
  await Promise.all(
    [roleIdYapper, roleIdReactor].map((id) => holdersOf(id).current(guild)),
  );

  const messages = await fetchMessagesSince(
    channel,
    Date.now() - periodMinutes * 60 * 1000,
  );
  const authorIds = messages
    .filter((message) => !message.author.bot)
    .map((message) => message.author.id);
  if (authorIds.length === 0) return;

  await passRole(guild, roleIdYapper, authorIds);
  await passRole(guild, roleIdReactor, await collectReactors(messages));
}

const ActivityRoleAssignmentJob = {
  async startJob({
    periodMinutes = 60,
    intervalMinutes = 1,
    ...jobConfig
  }: ActivityRoleJobConfig): Promise<void> {
    const { client } = jobConfig;
    client.on(Events.MessageReactionRemove, (reaction) =>
      forgetReactions(reaction.message.id),
    );
    client.on(Events.MessageReactionRemoveAll, (message) =>
      forgetReactions(message.id),
    );
    client.on(Events.MessageReactionRemoveEmoji, (reaction) =>
      forgetReactions(reaction.message.id),
    );
    runEvery("ActivityRoleAssignmentJob", 1000 * 60 * intervalMinutes, () =>
      assignActivityRoles({ ...jobConfig, periodMinutes }),
    );
  },
};

export default ActivityRoleAssignmentJob;
