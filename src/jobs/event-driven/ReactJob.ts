import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import { RoleHolders } from "#root/jobs/guildRoles.ts";
import { runEvery } from "#root/jobs/schedule.ts";
import config from "#root/config.ts";
import type { Client, Guild, MessageReaction, User } from "discord.js";
import type { MongoClient } from "mongodb";

interface QueueItem {
  reaction: MessageReaction;
  user: User;
}

const FLAG_ROLE_MS = 30 * 60 * 1000;

let queueIsProcessing = false;
const queue: QueueItem[] = [];

/**
 * When each wearer last reacted with the flag (ms), or was first seen with
 * the role by a bot that had just started. Not stored: a restart gives the
 * few who wear it at most another half hour.
 */
const lastFlagAt = new Map<string, number>();

let holders: RoleHolders | null = null;

/** The primary guild and its flag role's wearers, or null without either. */
function flagRole(
  client: Client,
): { guild: Guild; flagHolders: RoleHolders } | null {
  const guild = DiscordUtilityService.getGuildById(
    client,
    config.GUILD_ID_PRIMARY || "",
  );
  const roleId = config.ROLE_ID_FLAG;
  if (!guild || !roleId || !guild.roles.cache.has(roleId)) return null;
  holders ??= new RoleHolders(roleId);
  return { guild, flagHolders: holders };
}

async function generateReactors(
  client: Client,
  reaction: MessageReaction,
  user: User,
) {
  const emojiId =
    reaction.emoji.id ||
    (reaction as unknown as { _emoji?: { id?: string } })._emoji?.id;
  // if reaction is flag emoji, give flag role
  if (emojiId !== config.EMOJI_ID_FLAG) return;
  const flag = flagRole(client);
  if (!flag) return;
  // Noted before the role is given: the sweep may run in between.
  lastFlagAt.set(user.id, Date.now());
  await flag.flagHolders.add(flag.guild, user.id);
}

/**
 * Take the flag role from everyone whose last flag is over 30 minutes old.
 * A wearer whose time is unknown may have got it a moment before a restart:
 * their half hour counts from now.
 */
export async function clearReactors(client: Client): Promise<void> {
  const flag = flagRole(client);
  if (!flag) return;
  const { guild, flagHolders } = flag;
  const isRecent = (userId: string) =>
    (lastFlagAt.get(userId) ?? 0) >= Date.now() - FLAG_ROLE_MS;

  const wearers = await flagHolders.current(guild);
  for (const userId of wearers) {
    if (!lastFlagAt.has(userId)) lastFlagAt.set(userId, Date.now());
    // Asked per member, not once for all: someone may react during the sweep.
    if (isRecent(userId)) continue;
    const change = await flagHolders.remove(guild, userId);
    // Someone who reacted during the removal may have lost the new role.
    if (isRecent(userId)) await flagHolders.add(guild, userId);
    else if (change !== "failed") lastFlagAt.delete(userId);
  }
  // Before the whole list was read, someone missing from it may well wear
  // the role, and without their time they would get another half hour.
  if (!flagHolders.isListed) return;
  for (const userId of lastFlagAt.keys()) {
    if (!wearers.has(userId) && !isRecent(userId)) lastFlagAt.delete(userId);
  }
}

const ReactJob = {
  async startJob(client: Client, _mongo: MongoClient): Promise<void> {
    runEvery("ReactJob", 1000 * 60, () => clearReactors(client));
  },
  async processJob(
    client: Client,
    _mongo: MongoClient,
    reaction: MessageReaction,
    user: User,
  ): Promise<void> {
    queue.push({ reaction, user });
    if (queueIsProcessing) return;
    queueIsProcessing = true;
    try {
      while (queue.length > 0) {
        const item = queue.shift();
        if (item) {
          try {
            await generateReactors(client, item.reaction, item.user);
          } catch (error: unknown) {
            console.error(
              "❌ [ReactJob] generateReactors failed — continuing queue:",
              error,
            );
          }
        }
      }
    } finally {
      queueIsProcessing = false;
    }
  },
};

export default ReactJob;
