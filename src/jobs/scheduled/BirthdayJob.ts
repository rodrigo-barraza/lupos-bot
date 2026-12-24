import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import BirthdayOnboarding, {
  MONTHS,
  currentBirthdayMonth,
} from "#root/services/discord/BirthdayOnboarding.ts";
import { changeRole, listGuildMembers } from "#root/jobs/guildRoles.ts";
import { runNowAndEveryMidnight } from "#root/jobs/schedule.ts";
import birthdays from "#root/arrays/birthdays.ts";
import config from "#root/config.ts";
import type { Client } from "discord.js";
import type { MongoClient } from "mongodb";

/**
 * Give the birthday role to everyone whose month it is and take it from
 * everyone else. Throws when any of it could not be done, so the schedule
 * tries again. That includes the stored birthdays: going on without them
 * would take the role from the very people it is meant for.
 */
export async function assignBirthdayRoles(
  client: Client,
  mongo: MongoClient,
): Promise<void> {
  const guild = DiscordUtilityService.getGuildById(
    client,
    config.GUILD_ID_PRIMARY || "",
  );
  const roleId = config.ROLE_ID_BIRTHDAY_MONTH;
  if (!guild || !roleId) return;

  const monthNumber = currentBirthdayMonth();
  const month = MONTHS[monthNumber - 1];
  // The hand-kept list names people by username, the onboarding DM by id.
  const usernames = new Set(
    birthdays.find(
      (item: { month: string; users: string[] }) => item.month === month,
    )?.users,
  );
  const userIds = new Set(
    await BirthdayOnboarding.getUserIdsForMonth(mongo, monthNumber),
  );

  let added = 0;
  let removed = 0;
  let failed = 0;
  for (const member of await listGuildMembers(guild)) {
    const isTheirMonth =
      userIds.has(member.id) || usernames.has(member.username);
    if (isTheirMonth === member.roleIds.includes(roleId)) continue;
    const change = await changeRole(
      guild,
      isTheirMonth ? "add" : "remove",
      member.id,
      roleId,
    );
    if (change === "failed") failed++;
    else if (change === "done" && isTheirMonth) added++;
    else if (change === "done") removed++;
  }

  console.log(
    `🎂 [BirthdayJob] ${month}: birthday role given to ${added}, taken from ${removed}, failed for ${failed}`,
  );
  if (failed > 0) throw new Error(`${failed} birthday role change(s) failed`);
}

const BirthdayJob = {
  async startJob(client: Client, mongo: MongoClient): Promise<void> {
    runNowAndEveryMidnight("BirthdayJob", () =>
      assignBirthdayRoles(client, mongo),
    );
  },
};

export default BirthdayJob;
