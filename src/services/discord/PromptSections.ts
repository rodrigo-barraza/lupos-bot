// ============================================================
// PromptSections — the description of where Lupos is and who is there
// ============================================================
// Each function writes its own "# …" sections of the platform context's
// description; PromptBuilder puts them in order.
// ============================================================

import type {
  Collection,
  GuildMember,
  Message,
  TextChannel,
  ThreadChannel,
  User,
} from "discord.js";

import {
  buildParticipantRosterLine,
  generateDescription,
} from "#root/services/discord/ParticipantDossier.ts";
import type {
  ConversationPeople,
  TurnSession,
} from "#root/services/discord/ReplyTurnInput.ts";
import utilities from "#root/utilities.ts";

/** Who he is, and the server and channel the message was sent in. */
export function describePlace(message: Message, bot: User): string {
  let systemPrompt = `# Discord client information`;
  systemPrompt += `\n- Your name: ${utilities.getCombinedNamesFromUserOrMember({ user: bot })}`;
  systemPrompt += `\n- Your discord user ID tag: <@${bot.id}>`;
  systemPrompt += `\n- To mention, tag or reply to someone, you do it by mentioning their Discord user ID tag. For example, to mention me, you would type <@${bot.id}>.`;

  const guild = message.guild;
  if (guild) {
    // Slim envelope: no bans fetch (a REST call per turn for one flavor
    // line) and no voice-channel roster — the agent pulls live voice
    // occupancy on demand via get_discord_voice_channel_members.
    systemPrompt += `\n\n# Discord server information`;
    systemPrompt += `\n- You are in the discord server called: ${guild.name}.`;
    if (guild.description) {
      systemPrompt += `\n- The server description is: ${guild.description}`;
    }
    systemPrompt += `\n- This server has ${guild.memberCount} members, ${guild.channels.cache.size} channels, and ${guild.premiumSubscriptionCount} nitro boosts.`;
  }
  if (message?.channel) {
    const channel = message.channel as TextChannel | ThreadChannel;
    systemPrompt += `\n\n# Discord channel information`;
    if (channel.name) {
      systemPrompt += `\n- You are in the channel called: ${channel.name}`;
    }
    if ((channel as TextChannel).topic) {
      systemPrompt += `\n- The channel topic is: ${(channel as TextChannel).topic}.`;
    }
  }
  return systemPrompt;
}

/** `systemPrompt` with the full dossier of the message's author. */
export async function describeAuthor(
  systemPrompt: string,
  message: Message,
  recentMessages: Collection<string, Message>,
  {
    participantsCollection,
    participantsMembersCollection,
    participantsUsersCollection,
    participantsAvatarsCollection,
  }: ConversationPeople,
): Promise<string> {
  let participantMember: GuildMember | undefined;
  let participantUser: User | undefined;

  // Slim envelope: no batch avatar/banner pre-captioning — reference
  // avatars reach the model as actual images, and the agent calls
  // describe_image / get_discord_user_profile when it wants more.

  // Process primary participant (message author) — full dossier
  if (!participantsCollection?.size) return systemPrompt;
  const primaryParticipant = participantsCollection.get(message.author?.id);
  if (primaryParticipant && (primaryParticipant as { user?: User }).user) {
    participantMember = participantsMembersCollection.get(message.author?.id);
    participantUser = participantsUsersCollection.get(message.author?.id);
  }
  return generateDescription(
    systemPrompt,
    message,
    message.author,
    Array.from(recentMessages.values()),
    participantsAvatarsCollection,
    participantMember,
    participantUser,
  );
}

/** The members mentioned, but for the one he answers. */
function mentionedMembers(
  authorId: string,
  {
    memberMentionsCollection,
    participantsMembersCollection,
    participantsUsersCollection,
  }: ConversationPeople,
  recentMessages: Message[],
): string {
  let lines = "";
  if (memberMentionsCollection?.size) {
    // Skip the target user — they're already in "About me" above
    const filteredMemberMentions = memberMentionsCollection.filter(
      (member: GuildMember) => member.id !== authorId,
    );
    if (filteredMemberMentions.size > 0) {
      lines += `\n\n# Mentioned members in this server (${filteredMemberMentions.size})`;
      for (const member of filteredMemberMentions.values()) {
        const rosterLine = buildParticipantRosterLine(
          participantsUsersCollection.get(member.id) || member.user,
          participantsMembersCollection.get(member.id) || member,
          member.id,
          recentMessages,
        );
        if (rosterLine) lines += `\n${rosterLine}`;
      }
    }
  }
  return lines;
}

/** The people mentioned who are not in this server. */
function mentionedUsers(
  {
    userMentionsCollection,
    participantsMembersCollection,
    participantsUsersCollection,
  }: ConversationPeople,
  recentMessages: Message[],
): string {
  let lines = "";
  if (userMentionsCollection?.size) {
    lines += `\n\n# Mentioned users not in this server (${userMentionsCollection.size})`;
    for (const user of userMentionsCollection.values()) {
      const rosterLine = buildParticipantRosterLine(
        participantsUsersCollection.get(user.id) || user,
        participantsMembersCollection.get(user.id),
        user.id,
        recentMessages,
      );
      if (rosterLine) lines += `\n${rosterLine}`;
    }
  }
  return lines;
}

/** Everyone else who spoke (size > 1 since it includes Lupos). */
function secondaryParticipants(
  authorId: string,
  {
    memberMentionsCollection,
    userMentionsCollection,
    participantsCollection,
    participantsMembersCollection,
    participantsUsersCollection,
  }: ConversationPeople,
  recentMessages: Message[],
): string {
  let lines = "";
  if (participantsCollection?.size > 1) {
    // Skip users already listed in "About me" or "Mentioned members" to avoid duplication
    const filteredParticipants = participantsCollection.filter(
      (participant: GuildMember | User | Record<string, unknown>) => {
        const pId =
          (participant as { user?: { id: string }; id?: string }).user?.id ||
          (participant as { user?: { id: string }; id?: string }).id;
        if (!pId) return false;
        if (pId === authorId) return false;
        if (memberMentionsCollection?.has(pId)) return false;
        if (userMentionsCollection?.has(pId)) return false;
        return true;
      },
    );
    if (filteredParticipants.size > 0) {
      lines += `\n\n# Secondary participants (${filteredParticipants.size})`;
      lines += `\nYou are aware of other participants in this conversation, but you are only replying to me.`;
      for (const participant of filteredParticipants.values()) {
        const pId =
          (participant as { user?: { id: string }; id: string }).user?.id ||
          (participant as { id: string }).id;
        const rosterLine = buildParticipantRosterLine(
          participantsUsersCollection.get(pId),
          participantsMembersCollection.get(pId),
          pId,
          recentMessages,
        );
        if (rosterLine) lines += `\n${rosterLine}`;
      }
    }
  }
  return lines;
}

/**
 * One roster line for each person but the author — the agent deepens on
 * demand via get_discord_user_profile, so no member is fetched for it.
 */
export function describeOthers(
  message: Message,
  recentMessages: Collection<string, Message>,
  people: ConversationPeople,
): string {
  const history = Array.from(recentMessages.values());
  return (
    mentionedMembers(message.author.id, people, history) +
    mentionedUsers(people, history) +
    secondaryParticipants(message.author.id, people, history)
  );
}

/** The custom emojis he can type, with what they show. */
export function describeEmojis(
  messagesEmojisCollection: Collection<string, unknown>,
): string {
  if (!messagesEmojisCollection?.size) return "";
  let lines = "";
  lines += `\n\n# A list of custom emoji names and their descriptions in this conversation (${messagesEmojisCollection.size})`;
  lines += `\nTo use these emojis, type them exactly as listed. Good examples: <a:emoji_name:1065508812565528596> (animated), <:emoji_name:1065508812565528596>. Bad example: :emoji_name:`;

  for (const [emoji, emojiObj] of messagesEmojisCollection.entries()) {
    const emojiObject = emojiObj as { caption?: string };
    const { caption } = emojiObject;
    lines += `\n- ${emoji}${caption ? `: ${caption}` : ""}`;
  }
  return lines;
}

/**
 * Memory retrieval is handled server-side by Prism's SystemPromptAssembler:
 * these are the people it scopes its memory search to.
 */
export function participantUserIdsOf(
  message: Message,
  {
    memberMentionsCollection,
    userMentionsCollection,
    participantsCollection,
  }: ConversationPeople,
  session: TurnSession | undefined,
): string[] {
  const participantUserIds: string[] = [];
  if (!message.guildId) return participantUserIds;
  if (message.author?.id) participantUserIds.push(message.author.id);
  for (const [id] of memberMentionsCollection.entries()) {
    if (!participantUserIds.includes(id)) participantUserIds.push(id);
  }
  for (const [id] of userMentionsCollection.entries()) {
    if (!participantUserIds.includes(id)) participantUserIds.push(id);
  }
  // Add secondary participants
  if (participantsCollection?.size) {
    for (const participant of participantsCollection.values()) {
      const pId =
        (participant as { user?: { id: string }; id?: string }).user?.id ||
        (participant as { user?: { id: string }; id?: string }).id;
      if (pId && !participantUserIds.includes(pId)) {
        participantUserIds.push(pId);
      }
    }
  }
  // Piggyback requests extract only the new slice — fold in everyone
  // from the frozen session so Prism's memory search keeps its scope.
  for (const pId of session?.cumulativeParticipantUserIds ?? []) {
    if (!participantUserIds.includes(pId)) participantUserIds.push(pId);
  }
  return participantUserIds;
}
