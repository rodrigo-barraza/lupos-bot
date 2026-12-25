// ============================================================
// ParticipantDossier — what the prompt says about a person
// ============================================================
// Whoever Lupos is answering gets the whole dossier; everyone else in the
// conversation gets one roster line, and the agent asks for more when it
// wants it (get_discord_user_profile).
// ============================================================

import type {
  Activity,
  Collection as DiscordCollection,
  GuildMember,
  Message,
  PermissionResolvable,
  Presence,
  Role,
  TextChannel,
  User,
  VoiceState,
} from "discord.js";
import { GetColorName } from "hex-color-to-color-name";

import utilities from "#root/utilities.ts";
import TemporalHelpers from "#root/utilities/TemporalHelpers.ts";

/**
 * Format an epoch-milliseconds timestamp as an absolute date string
 * ("LLLL dd, yyyy 'at' hh:mm:ss a") plus a relative string ("3 days ago").
 * Pure formatting dedup of the repeated
 * fromMillis → format → toRelative triplet in generateDescription.
 */
function formatAbsoluteAndRelative(ms: number) {
  const dateTime = TemporalHelpers.fromMillis(ms);
  return {
    absolute: TemporalHelpers.format(dateTime, "LLLL dd, yyyy 'at' hh:mm:ss a"),
    relative: TemporalHelpers.toRelative(dateTime),
  };
}

/**
 * When a member's newest message was sent, or null when they have none.
 * `messages` runs oldest to newest; `exceptId` is a message not to count.
 */
function lastMessageDates(
  messages: Message[],
  userId: string,
  exceptId?: string,
) {
  const last = messages.findLast(
    (message) => message.author.id === userId && message.id !== exceptId,
  );
  return last ? formatAbsoluteAndRelative(last.createdTimestamp) : null;
}

/** The user behind whichever of the three is known. */
function userOf(
  user: User | undefined,
  member: GuildMember | undefined,
  participant: User | GuildMember,
): User | undefined {
  if (user) return user;
  if (member) return member.user;
  if (!participant) return undefined;
  return "user" in participant ? participant.user : (participant as User);
}

/** Their avatar, how much they have been saying, and their names. */
function identityLines(
  user: User,
  member: GuildMember | undefined,
  messages: Message[],
  avatarUrl: string | null | undefined,
): string {
  let lines = "";
  // Avatar URL is a handle for image tools (describe_image on demand) —
  // no pre-computed vision caption.
  if (avatarUrl) {
    lines += `\n- Avatar URL: ${avatarUrl}`;
  }

  const totalMessages = messages.filter(
    (message: Message) => message.author.id === user.id,
  ).length;
  if (totalMessages) {
    lines += `\n- Total from the last ${messages.length} messages: ${totalMessages} messages`;
  }

  if (user?.id) {
    lines += `\n- Discord user ID tag (use this to mention/tag them): <@${user.id}>`;
  }
  if (member?.nickname) {
    lines += `\n- Nickname: ${member?.nickname}`;
  } // Server-specific nickname
  if (user?.globalName) {
    lines += `\n- Name: ${user.globalName}`;
  } // Discord nickname
  if (user?.username) {
    lines += `\n- Username: ${user.username}`;
  } // Discord username

  return lines;
}

/** Whether they are online, and what they are up to. */
function presenceLines(presence: Presence | null | undefined): string {
  let lines = "";
  if (presence?.status) {
    lines += `\n- Status: ${presence.status}`; // online, idle, dnd, offline
    if (presence.status === "online") {
      if (presence.clientStatus) {
        const platforms = Object.keys(presence.clientStatus);
        lines += `\n- Active on: ${platforms.join(", ")}`;
      }
    }
  }
  if (presence?.activities && presence.activities.length > 0) {
    const customStatus = presence.activities.find(
      (a: Activity) => a.type === 4,
    );
    if (customStatus?.state) {
      lines += `\n- Custom status: "${customStatus.state}"`;
    }

    // Current activities (playing games, listening to music, etc.)
    const activities = presence.activities
      .filter((a: Activity) => a.type !== 4)
      .map((a: Activity) => {
        const types = [
          "Playing",
          "Streaming",
          "Listening to",
          "Watching",
          "Custom",
          "Competing",
        ];
        const state = a.state ? `: (${a.state})` : "";
        return `${types[a.type]} ${a.name}${state}`;
      });
    if (activities.length > 0) {
      lines += `\n- Activities: ${activities.join(", ")}`;
    }
  }
  return lines;
}

/** Their color, the age of their account and when they last spoke. */
function accountLines(
  user: User,
  lastSent: { absolute: string; relative: string } | null,
): string {
  let lines = "";
  if (user?.accentColor) {
    // User must be force-fetched to get this property
    const toHex = (d: number) =>
      "#" + d.toString(16).padStart(6, "0").toUpperCase();
    const hexColor = toHex(user.accentColor);
    const colorName = GetColorName ? GetColorName(hexColor) : hexColor;
    lines += `\n- Profile color (their choice of color): ${colorName} (${hexColor})`;
  }

  {
    const { absolute: accountCreatedAt, relative: accountCreatedAtRelative } =
      formatAbsoluteAndRelative(user.createdTimestamp);
    lines += `\n- Account creation date: ${accountCreatedAt} (${accountCreatedAtRelative})`;
  }
  if (lastSent) {
    lines += `\n- Last message sent on: ${lastSent.absolute} (${lastSent.relative})`;
  }
  return lines;
}

/** Their timeout, when they joined and whether they boost. */
function membershipLines(member: GuildMember | undefined): string {
  let lines = "";
  // is timed out
  if (member?.communicationDisabledUntilTimestamp) {
    const disabledDateTime = TemporalHelpers.fromMillis(
      member.communicationDisabledUntilTimestamp,
    );
    if (member.communicationDisabledUntilTimestamp > Date.now()) {
      lines += `\n- Timed out until: ${TemporalHelpers.toRelative(disabledDateTime)}`;
    } else {
      lines += `\n- Last timed out at: ${TemporalHelpers.toRelative(disabledDateTime)}`;
    }
  }
  // when they joined the server
  if (member && member.joinedTimestamp) {
    const { absolute: serverJoinDateAt, relative: serverJoinDateRelative } =
      formatAbsoluteAndRelative(member.joinedTimestamp);
    lines += `\n- Join date: ${serverJoinDateAt} (${serverJoinDateRelative})`;
  }
  // is boosting the server
  if (member?.premiumSinceTimestamp) {
    const { absolute: boostDateAt, relative: boostDateRelative } =
      formatAbsoluteAndRelative(member.premiumSinceTimestamp);
    lines += `\n- Boosting since: ${boostDateAt} (${boostDateRelative})`;
  }
  return lines;
}

/** What they may do in the server, and in this channel. */
function permissionLines(
  member: GuildMember | undefined,
  channel: Message["channel"],
): string {
  let lines = "";
  if (member?.permissions?.has("Administrator")) {
    lines += `\n- Has administrator permissions`;
  }
  const modPerms = [
    "ManageMessages",
    "KickMembers",
    "BanMembers",
    "ManageRoles",
  ];
  const hasModPerms = modPerms.filter((perm: string) =>
    member?.permissions?.has(perm as PermissionResolvable),
  );
  if (hasModPerms.length > 0) {
    lines += `\n- Moderation permissions: ${hasModPerms.join(", ")}`;
  }
  const channelPerms =
    member && channel ? member.permissionsIn(channel as TextChannel) : null;
  if (channelPerms) {
    if (!channelPerms.has("SendMessages")) {
      lines += `\n- Cannot send messages in this channel`;
    }
    if (!channelPerms.has("ViewChannel")) {
      lines += `\n- Cannot view this channel (but was mentioned)`;
    }
  }
  return lines;
}

/** What Lupos may do to them, and the roles they hold. */
function standingLines(member: GuildMember | undefined): string {
  if (!member) {
    return `\n- They have left the server and are no longer in the chat because they ran away.`;
  }
  let lines = "";
  // + Manageable
  if (member.kickable) {
    lines += `\n- You can kick or ban them from the server`;
  } else {
    lines += `\n- You cannot kick or ban them from the server. You do not have permission to do so.`;
  }
  if (member.manageable) {
    lines += `\n- You can manage this user's roles`;
  } else {
    lines += `\n- You cannot manage this user's roles.`;
  }
  // - Manageable
  // + Server Roles
  if (member.roles?.cache.size > 1) {
    lines += `\n- Roles: ${member.roles.cache
      .filter((role: Role) => role.name !== "@everyone")
      .map((role: Role) => role.name)
      .join(", ")}`;
    if (member.roles.highest) {
      lines += `\n- Current highest role: ${member.roles.highest.name}`;
    }
  } else {
    lines += `\n- Roles: No roles`;
  }
  // - Server Roles
  if (member.displayHexColor) {
    lines += `\n- Display name color (dependant on current highest role): ${GetColorName(member?.displayHexColor)} (${member.displayHexColor})`;
  }
  return lines;
}

/** The voice channel they are in, and how they are in it. */
function voiceLines(voice: VoiceState | undefined): string {
  if (!voice?.channel) return "";
  let lines = `\n- In voice channel: ${voice.channel.name}`;
  if (voice.deaf || voice.selfDeaf) {
    lines += `\n- Deafened in voice`;
  }
  if (voice.mute || voice.selfMute) {
    lines += `\n- Muted in voice`;
  }
  const voiceState = voice as VoiceState & {
    cameraOn?: boolean;
    streaming?: boolean;
  };
  if (voiceState.streaming) {
    lines += `\n- Streaming in voice`;
  }
  if (voiceState.cameraOn) {
    lines += `\n- Camera on in voice`;
  }
  if (voiceState.suppress) {
    lines += `\n- Suppressed in voice`;
  }
  if (voiceState.requestToSpeakTimestamp) {
    lines += `\n- Requested to speak in voice`;
  }
  return lines;
}

/**
 * Full dossier for the PRIMARY participant (the message author) only.
 * Everyone else gets a one-line roster entry (buildParticipantRosterLine);
 * the agent deepens on demand via get_discord_user_profile.
 */
export async function generateDescription(
  systemPrompt: string,
  message: Message,
  participant: User | GuildMember, //is either user or member
  messages: Message[],
  participantsAvatarsCollection: DiscordCollection<string, string | null>,
  member: GuildMember | undefined,
  user: User | undefined,
) {
  const known = userOf(user, member, participant);
  if (!known) {
    console.error("No user found for participant:", participant);
    return systemPrompt;
  }

  const combinedNames = utilities.getCombinedNamesFromUserOrMember({
    member,
    user: known,
  });
  // The message being answered says nothing about when they last spoke.
  const lastSent = lastMessageDates(messages, known.id, message.id);

  systemPrompt += `\n\n# About me: ${combinedNames}`;
  systemPrompt += `\n- PRIMARY TARGET: You're replying to me only (aware of others but ignore them)`;
  systemPrompt += identityLines(
    known,
    member,
    messages,
    participantsAvatarsCollection.get(known.id),
  );
  systemPrompt += presenceLines(member?.presence);
  systemPrompt += accountLines(known, lastSent);
  systemPrompt += membershipLines(member);
  systemPrompt += permissionLines(member, message.channel);
  systemPrompt += standingLines(member);
  if (known.bot) {
    systemPrompt += `\n- They are a bot`;
  }
  systemPrompt += voiceLines(member?.voice);

  return systemPrompt;
}

/**
 * One-line roster entry for a non-primary participant. Replaces the full
 * per-participant dossier — the agent fetches presence, roles, permissions,
 * dates, and voice state on demand via get_discord_user_profile using the
 * numeric user ID from the <@id> tag.
 */
export function buildParticipantRosterLine(
  user: User | undefined,
  member: GuildMember | undefined,
  fallbackId: string | undefined,
  messages: Message[],
): string | null {
  const id = user?.id || member?.id || fallbackId;
  if (!id) return null;
  const combinedNames = utilities.getCombinedNamesFromUserOrMember({
    member,
    user,
  });
  let line = `- <@${id}> ${combinedNames}`;
  const totalMessages = messages.filter(
    (message: Message) => message.author.id === id,
  ).length;
  const lastSent = lastMessageDates(messages, id);
  if (lastSent) {
    line += ` — ${totalMessages} of the last ${messages.length} messages, last one ${lastSent.relative}`;
  }
  if (user?.bot) {
    line += ` — bot`;
  }
  return line;
}
