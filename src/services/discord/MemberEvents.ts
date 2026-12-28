// ============================================================
// MemberEvents: who joins, changes, leaves or enters a voice channel
// ============================================================

import { EmbedBuilder } from "discord.js";
import type { Client, GuildMember, TextChannel, VoiceState } from "discord.js";
import type { MongoClient } from "mongodb";

import config from "#root/config.ts";
import LogFormatter from "#root/formatters/LogFormatter.ts";
import PermanentTimeOutJob from "#root/jobs/scheduled/PermanentTimeOutJob.ts";
import {
  kickIfForbiddenCombo,
  kickIfTooNew,
} from "#root/services/AccountGuardService.ts";
import BotSettingsService from "#root/services/BotSettingsService.ts";
import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
// Importing BirthdayOnboarding also registers its "birthday-month-" button handler
import BirthdayOnboarding from "#root/services/discord/BirthdayOnboarding.ts";
import { generateRolesEmbedMessage } from "#root/services/discord/RolePicker.ts";
import { forgetPerson } from "#root/services/looks/LookStore.ts";
import TemporalHelpers from "#root/utilities/TemporalHelpers.ts";

// Whenever a new member joins the server
export async function luposOnGuildMemberAdd(
  client: Client,
  mongo: MongoClient,
  member: GuildMember,
) {
  const functionName = "luposOnGuildMemberAdd";
  if (member.guild.id !== config.GUILD_ID_PRIMARY) return;
  console.log(...LogFormatter.memberJoinedGuild(functionName, member));

  // Kick accounts less than 4 weeks old (unless whitelisted)
  const wasKicked = await kickIfTooNew(member, functionName);
  if (wasKicked) return;

  // Assign politics mute role if user is in the muted list
  if (
    BotSettingsService.get("USER_IDS_POLITICS_MUTED").includes(member.id) &&
    config.ROLE_ID_POLITICS_MUTE
  ) {
    await DiscordUtilityService.addRoleToMember(
      member,
      config.ROLE_ID_POLITICS_MUTE,
    );
  }

  await PermanentTimeOutJob.applyOnJoin(client, member);

  // Rejoin safety net: restore the birthday role for members who already
  // picked a month. The DM prompt is sent after onboarding completes.
  await BirthdayOnboarding.syncExistingBirthday(client, member);
}

// Whenever a member is updated
export async function luposOnGuildMemberUpdate(
  client: Client,
  mongo: MongoClient,
  oldMember: GuildMember,
  newMember: GuildMember,
) {
  const functionName = "luposOnGuildMemberUpdate";

  // Revert bot nickname if changed in specific server
  if (
    newMember.guild.id === (config.GUILD_ID_GROBBULUS as string) &&
    newMember.id === client.user!.id
  ) {
    const expectedNickname = "Lupos";
    // Only act if nickname changed AND is not the expected name
    if (
      oldMember.nickname !== newMember.nickname &&
      newMember.nickname !== expectedNickname
    ) {
      try {
        await newMember.setNickname(expectedNickname);
        console.log(
          `[${functionName}] Bot nickname was changed to "${newMember.nickname}", reverted to "${expectedNickname}"`,
        );
      } catch (error: unknown) {
        console.error(
          `[${functionName}] Failed to revert bot nickname:`,
          error,
        );
      }
    }
  }

  if (oldMember.guild.id !== config.GUILD_ID_PRIMARY) return;

  // Kick if member now holds the forbidden role combo (Horde + Apex Legends).
  // Always check — oldMember can be a partial with an empty role cache,
  // making size-based comparisons unreliable.
  await kickIfForbiddenCombo(newMember, functionName);

  // Whenever a user completes onboarding
  const justFinished = BirthdayOnboarding.hasJustFinished(oldMember, newMember);
  if (justFinished) {
    console.log(
      ...LogFormatter.memberUpdateOnboardingComplete(functionName, newMember),
    );
    await generateRolesEmbedMessage(client);
  } else if (!oldMember.partial || !BirthdayOnboarding.isFinished(newMember)) {
    return;
  }

  // Re-check both guards. After onboarding the member has all their chosen
  // roles; one not seen before may have joined while the bot was away.
  const freshMember = await newMember.guild.members.fetch(newMember.id);
  if (await kickIfTooNew(freshMember, functionName)) return;
  if (await kickIfForbiddenCombo(freshMember, functionName)) return;

  // DM the birthday month picker (skips bots, rejoins, closed DMs)
  if (justFinished) {
    await BirthdayOnboarding.sendBirthdayPrompt(client, freshMember);
  }
}

export async function luposOnGuildMemberRemove(
  client: Client,
  mongo: MongoClient,
  member: GuildMember,
) {
  // The nightly upkeep forgets them too, should this fail.
  await forgetPerson(member.guild.id, member.id).catch((error: unknown) =>
    console.warn(
      `🪞 [luposOnGuildMemberRemove] The look of ${member.id} was not forgotten yet: ${(error as Error)?.message ?? error}`,
    ),
  );
  if (member.guild.id === (config.GUILD_ID_PRIMARY as string)) {
    if (config.CHANNEL_ID_LEAVERS) {
      const leaversLogChannel = DiscordUtilityService.getChannelById(
        client,
        config.CHANNEL_ID_LEAVERS,
      ) as TextChannel;
      if (leaversLogChannel) {
        let description = "";
        description += `Tag: <@${member.id}>\n`;
        description += `ID: \`${member.user.id}\`\n`;
        description += `Global Name: \`${member.user.globalName}\`\n`;
        description += `Username: \`${member.user.username}\`\n`;
        if (member.joinedTimestamp) {
          const joinedDateTime = TemporalHelpers.fromMillis(
            member.joinedTimestamp,
          );
          // Friday, October 14, 1983, 9:30:33 AM Eastern Daylight Time
          const joinedDate =
            TemporalHelpers.formatDateTimeHugeWithSeconds(joinedDateTime);
          description += `Joined Server: \`${joinedDate}\`\n`;
        }
        description += `Current Member Count: \`${member.guild.memberCount}\`\n`;
        const embed = new EmbedBuilder()
          .setAuthor({
            name: member.user.username,
            iconURL: member.user.displayAvatarURL(),
          })
          .setTitle(`${member.user.username} has left the server`)
          .setDescription(description)
          .setColor("#FF0000");
        // .setTimestamp()
        // .setFooter({ text: `User ID: ${member.id}`, iconURL: member.user.displayAvatarURL() });
        await leaversLogChannel.send({ embeds: [embed] });
      }
    }
  }
}

export async function luposOnVoiceStateUpdate(
  client: Client,
  mongo: MongoClient,
  oldState: VoiceState,
  newState: VoiceState,
) {
  if (newState.channelId) {
    if (!newState.member) return;
    console.log(...LogFormatter.memberJoinedVoiceChannel(newState));
    if (newState.member.guild.id === (config.GUILD_ID_PRIMARY as string)) {
      const voiceChatterRoleId = config.ROLE_ID_VOICE_CHATTER;
      if (voiceChatterRoleId) {
        await DiscordUtilityService.addRoleToMember(
          newState.member,
          voiceChatterRoleId,
        );
      }
    }
  } else {
    console.log(...LogFormatter.memberLeftVoiceChannel(oldState));
  }
}
