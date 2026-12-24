import BotSettingsService from "#root/services/BotSettingsService.ts";
import config from "#root/config.ts";
import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import LogFormatter from "#root/formatters/LogFormatter.ts";
import MongoService from "#root/services/MongoService.ts";
import { isNotInGuild } from "#root/jobs/guildRoles.ts";
import { runEvery } from "#root/jobs/schedule.ts";
import type { Client, Guild, GuildMember } from "discord.js";

// Discord caps a timeout, so a permanent one is a week-long one renewed an
// hour before it runs out.
const TIMEOUT_MS = 168 * 60 * 60 * 1000;
const RENEW_AFTER_MS = 167 * 60 * 60 * 1000;
const RETRY_AFTER_MS = 10 * 60 * 1000;
/** How often the list is looked at, so an id added to it applies at once. */
const CHECK_EVERY_MS = 60 * 1000;

/** Discord may round a time it stores; nobody else picks the same second. */
const SAME_TIMEOUT_WITHIN_MS = 1000;
const STATE_ID = "permanentTimeouts";

interface TimeoutStateDocument {
  _id: string;
  /** When the timeout this job gave each user runs out (ms), by user id. */
  until?: Record<string, number>;
}

/**
 * When each user is next acted on, by user id: a listed one timed out
 * again, one taken off the list tried again after a failed lift.
 */
const renewAt = new Map<string, number>();
const liftAt = new Map<string, number>();

/**
 * The stored `until`, in memory. Stored because someone can be taken off
 * the list after a restart, and only a timeout known to be this job's may
 * be lifted: a moderator can have set another since.
 */
const givenUntil = new Map<string, number>();
let isRestored = false;
let isStored = true;

function listedUserIds(): string[] {
  return BotSettingsService.get("USER_IDS_TIMED_OUT");
}

function stateCollection() {
  return MongoService.getDb("local").collection<TimeoutStateDocument>(
    "BotState",
  );
}

/**
 * Read the stored timeouts once, and write them after a change. Timing
 * people out does not wait for the database: a failure here is made up for
 * on the next check.
 */
async function syncState(): Promise<void> {
  try {
    if (!isRestored) {
      const state = await stateCollection().findOne({ _id: STATE_ID });
      for (const [userId, until] of Object.entries(state?.until ?? {})) {
        if (!givenUntil.has(userId)) givenUntil.set(userId, until);
      }
      isRestored = true;
    }
    if (isStored) return;
    isStored = true;
    await stateCollection().updateOne(
      { _id: STATE_ID },
      { $set: { until: Object.fromEntries(givenUntil) } },
      { upsert: true },
    );
  } catch (error: unknown) {
    isStored = false;
    console.error(
      "❌ [PermanentTimeOutJob] Could not sync the timeouts given:",
      error,
    );
  }
}

function forgetTimeout(userId: string) {
  givenUntil.delete(userId);
  liftAt.delete(userId);
  isStored = false;
}

/**
 * Time one listed user out and note when to do it next: when the timeout
 * runs out, or soon if it failed. Someone who is not in the server is
 * timed out when they come back.
 */
async function timeOutUser(
  client: Client,
  guild: Guild,
  userId: string,
): Promise<void> {
  const functionName = "timeOutUsers";
  let member: GuildMember | undefined;
  try {
    member = await guild.members.fetch(userId);
    console.log(
      ...LogFormatter.memberTimedOut(
        functionName,
        member,
        guild,
        TIMEOUT_MS / 1000,
      ),
    );
    const { communicationDisabledUntilTimestamp: until } = await member.timeout(
      TIMEOUT_MS,
      "Permanent timeout job",
    );
    renewAt.set(userId, Date.now() + RENEW_AFTER_MS);
    if (until) givenUntil.set(userId, until);
    isStored = false;
  } catch (error: unknown) {
    const isGone = isNotInGuild(error);
    renewAt.set(
      userId,
      Date.now() + (isGone ? RENEW_AFTER_MS : RETRY_AFTER_MS),
    );
    if (isGone) {
      const user = await DiscordUtilityService.getUserFromClientAndId(
        client,
        userId,
      );
      console.warn(
        ...(user
          ? LogFormatter.memberNotFound(functionName, user, guild)
          : LogFormatter.userNotFound(functionName, userId)),
      );
    } else {
      console.log(
        ...LogFormatter.memberTimeOutError(
          functionName,
          member as GuildMember,
          guild,
          error as Error,
        ),
      );
    }
  }
}

/**
 * End the timeout of someone taken off the list, unless a moderator has
 * replaced it with another.
 */
async function liftTimeout(
  guild: Guild,
  userId: string,
  until: number,
): Promise<void> {
  try {
    // The copy in memory can predate what a moderator did.
    const member = await guild.members.fetch({ user: userId, force: true });
    const current = member.communicationDisabledUntilTimestamp ?? 0;
    if (Math.abs(current - until) <= SAME_TIMEOUT_WITHIN_MS) {
      await member.timeout(null, "No longer on the permanent timeout list");
      console.log(`🔊 [PermanentTimeOutJob] Timeout of ${userId} lifted`);
    }
    forgetTimeout(userId);
  } catch (error: unknown) {
    if (isNotInGuild(error)) {
      // A timeout outlasts leaving, so it is lifted if they come back.
      liftAt.set(userId, until);
      return;
    }
    liftAt.set(userId, Date.now() + RETRY_AFTER_MS);
    console.error(
      `❌ [PermanentTimeOutJob] Could not lift the timeout of ${userId}, trying again:`,
      error,
    );
  }
}

/**
 * Time out every listed user whose timeout is due, new ids included, and
 * end the timeout of everyone taken off the list.
 */
export async function timeOutUsers(client: Client): Promise<void> {
  const guild = DiscordUtilityService.getGuildById(
    client,
    config.GUILD_ID_PRIMARY || "",
  );
  if (!guild) return;

  await syncState();
  const userIds = listedUserIds();
  for (const userId of renewAt.keys()) {
    if (!userIds.includes(userId)) renewAt.delete(userId);
  }
  for (const userId of userIds) {
    liftAt.delete(userId);
    if (Date.now() >= (renewAt.get(userId) ?? 0)) {
      await timeOutUser(client, guild, userId);
    }
  }
  for (const [userId, until] of givenUntil) {
    if (userIds.includes(userId)) continue;
    if (Date.now() >= until) forgetTimeout(userId);
    else if (Date.now() >= (liftAt.get(userId) ?? 0)) {
      await liftTimeout(guild, userId, until);
    }
  }
  await syncState();
}

const PermanentTimeOutJob = {
  async startJob(client: Client): Promise<void> {
    runEvery("PermanentTimeOutJob", CHECK_EVERY_MS, () => timeOutUsers(client));
  },

  /** Leaving and coming back does not end a permanent timeout. */
  async applyOnJoin(client: Client, member: GuildMember): Promise<void> {
    const until = givenUntil.get(member.id);
    if (listedUserIds().includes(member.id)) {
      await timeOutUser(client, member.guild, member.id);
    } else if (until) {
      await liftTimeout(member.guild, member.id, until);
    } else return;
    await syncState();
  },
};

export default PermanentTimeOutJob;
