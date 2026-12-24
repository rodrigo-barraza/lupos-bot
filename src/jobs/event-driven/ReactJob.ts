import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import { RoleHolders } from "#root/jobs/guildRoles.ts";
import { runEvery } from "#root/jobs/schedule.ts";
import config from "#root/config.ts";
import { MONGO_DB_NAME } from "#root/constants.ts";
import type { Client, Guild, MessageReaction, User } from "discord.js";
import type { MongoClient } from "mongodb";

/** When each member last reacted with the flag (ms), by user id. */
interface FlagStateDocument {
  _id: string;
  lastFlagAt?: Record<string, number>;
}

interface QueueItem {
  reaction: MessageReaction;
  user: User;
}

const FLAG_ROLE_MS = 30 * 60 * 1000;
const STATE_ID = "flagRole";

let queueIsProcessing = false;
const queue: QueueItem[] = [];

/**
 * The same times as the stored ones, in memory. Stored as well because a
 * restart would otherwise take the role from people who just got it.
 */
const lastFlagAt = new Map<string, number>();
/** The times the database does not have yet. */
const unstored = new Map<string, number>();
let isRestored = false;

function noteFlag(userId: string) {
  const now = Date.now();
  lastFlagAt.set(userId, now);
  unstored.set(userId, now);
}

function stateCollection(mongo: MongoClient) {
  return mongo.db(MONGO_DB_NAME).collection<FlagStateDocument>("BotState");
}

async function restoreFlagTimes(mongo: MongoClient): Promise<void> {
  if (isRestored) return;
  const state = await stateCollection(mongo).findOne({ _id: STATE_ID });
  for (const [userId, at] of Object.entries(state?.lastFlagAt ?? {})) {
    if (!lastFlagAt.has(userId)) lastFlagAt.set(userId, at);
  }
  isRestored = true;
}

/** Store the times still missing. What fails is tried again by the sweep. */
async function storeFlags(mongo: MongoClient): Promise<void> {
  const flags = [...unstored];
  if (flags.length === 0) return;
  try {
    await stateCollection(mongo).updateOne(
      { _id: STATE_ID },
      {
        $set: Object.fromEntries(
          flags.map(([userId, at]) => [`lastFlagAt.${userId}`, at]),
        ),
      },
      { upsert: true },
    );
    for (const [userId, at] of flags) {
      // Someone may have reacted again in the meantime.
      if (unstored.get(userId) === at) unstored.delete(userId);
    }
  } catch (error: unknown) {
    console.error("❌ [ReactJob] Could not store a flag reaction:", error);
  }
}

async function forgetFlags(
  mongo: MongoClient,
  userIds: string[],
): Promise<void> {
  if (userIds.length === 0) return;
  for (const userId of userIds) {
    lastFlagAt.delete(userId);
    unstored.delete(userId);
  }
  await stateCollection(mongo).updateOne(
    { _id: STATE_ID },
    { $unset: Object.fromEntries(userIds.map((id) => [`lastFlagAt.${id}`, ""])) },
  );
}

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
  mongo: MongoClient,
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
  // Noted and stored before the role is given: the sweep goes by these
  // times, and may run in between, or after a restart.
  noteFlag(user.id);
  await storeFlags(mongo);
  await flag.flagHolders.add(flag.guild, user.id);
}

/**
 * Take the flag role from everyone whose last flag is over 30 minutes old.
 * A wearer whose time is unknown may have got it a moment ago, with the
 * database away: their half hour counts from now.
 */
export async function clearReactors(
  client: Client,
  mongo: MongoClient,
): Promise<void> {
  const flag = flagRole(client);
  if (!flag) return;
  await restoreFlagTimes(mongo);
  const isRecent = (userId: string) =>
    (lastFlagAt.get(userId) ?? 0) >= Date.now() - FLAG_ROLE_MS;

  const stillWearing = new Set<string>();
  for (const userId of await flag.flagHolders.current(flag.guild)) {
    if (!lastFlagAt.has(userId)) noteFlag(userId);
    // Asked per member, not once for all: someone may react during the sweep.
    if (isRecent(userId)) continue;
    const change = await flag.flagHolders.remove(flag.guild, userId);
    if (change === "failed") stillWearing.add(userId);
  }
  await storeFlags(mongo);
  // Whoever could not be relieved of the role keeps their time, or the next
  // sweep would count another half hour.
  await forgetFlags(
    mongo,
    [...lastFlagAt.keys()].filter(
      (userId) => !isRecent(userId) && !stillWearing.has(userId),
    ),
  );
}

const ReactJob = {
  async startJob(client: Client, mongo: MongoClient): Promise<void> {
    runEvery("ReactJob", 1000 * 60, () => clearReactors(client, mongo));
  },
  async processJob(
    client: Client,
    mongo: MongoClient,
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
            await generateReactors(client, mongo, item.reaction, item.user);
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
