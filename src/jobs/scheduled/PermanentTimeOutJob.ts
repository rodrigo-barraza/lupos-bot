import BotSettingsService from "#root/services/BotSettingsService.ts";
import config from "#root/config.ts";
import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import LogFormatter from "#root/formatters/LogFormatter.ts";
import { runEvery } from "#root/jobs/schedule.ts";
import { RESTJSONErrorCodes } from "discord.js";
import type { Client, Guild, GuildMember } from "discord.js";

// Discord caps a timeout, so a permanent one is a week-long one renewed an
// hour before it runs out.
const TIMEOUT_MS = 168 * 60 * 60 * 1000;
const RENEW_AFTER_MS = 167 * 60 * 60 * 1000;
const RETRY_AFTER_MS = 10 * 60 * 1000;
/** How often the list is looked at, so an id added to it applies at once. */
const CHECK_EVERY_MS = 60 * 1000;

/** When each listed user's timeout is next due, by user id. */
const dueAt = new Map<string, number>();

function listedUserIds(): string[] {
  return BotSettingsService.get("USER_IDS_TIMED_OUT");
}

/**
 * Time one listed user out and note when to do it next: when the timeout
 * runs out if Discord gave an answer (someone who left is timed out when
 * they come back), soon if the request never got one.
 */
async function timeOutUser(
  client: Client,
  guild: Guild,
  userId: string,
): Promise<void> {
  const functionName = "timeOutUsers";
  let member: GuildMember | undefined;
  let nextInMs = RENEW_AFTER_MS;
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
    await member.timeout(TIMEOUT_MS, "Permanent timeout job");
  } catch (error: unknown) {
    const code = (error as { code?: unknown })?.code;
    if (typeof code !== "number") nextInMs = RETRY_AFTER_MS;
    if (code === RESTJSONErrorCodes.UnknownMember) {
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
  dueAt.set(userId, Date.now() + nextInMs);
}

/** Time out every listed user whose timeout is due, new ids included. */
export async function timeOutUsers(client: Client): Promise<void> {
  const guild = DiscordUtilityService.getGuildById(
    client,
    config.GUILD_ID_PRIMARY || "",
  );
  if (!guild) return;

  const userIds = listedUserIds();
  for (const userId of dueAt.keys()) {
    if (!userIds.includes(userId)) dueAt.delete(userId);
  }
  for (const userId of userIds) {
    if (Date.now() >= (dueAt.get(userId) ?? 0)) {
      await timeOutUser(client, guild, userId);
    }
  }
}

const PermanentTimeOutJob = {
  async startJob(client: Client): Promise<void> {
    runEvery("PermanentTimeOutJob", CHECK_EVERY_MS, () => timeOutUsers(client));
  },

  /** Leaving and coming back does not end a permanent timeout. */
  async applyOnJoin(client: Client, member: GuildMember): Promise<void> {
    if (!listedUserIds().includes(member.id)) return;
    await timeOutUser(client, member.guild, member.id);
  },
};

export default PermanentTimeOutJob;
