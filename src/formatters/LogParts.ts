// ============================================================
// LogParts — the parts of one log line: who, where, and what
// ============================================================

import utilities from "#root/utilities.ts";
import type {
  Client,
  Guild,
  GuildMember,
  Message,
  MessageReaction,
  Role,
  User,
  VoiceState,
  Interaction,
  Collection,
} from "discord.js";

const { slowBlink, bold } = utilities.ansiEscapeCodes(true);

export const styles = {
  white: "\x1b[38;5;255m",
  green: "\x1b[32m",
  blue: "\x1b[34m",
  red: "\x1b[31m",
  greenBackground: "\x1b[42m",
  blueBackground: "\x1b[44m",
  redBackground: "\x1b[41m",
  yellowBackground: "\x1b[43m",
  reset: "\x1b[0m",
};

/** The mega-params object for globalFormatter. */
export interface GlobalFormatterParams {
  // Required
  functionName?: string;
  logEmoji?: string;
  logName?: string;
  // Discord Info
  client?: Client;
  user?: User;
  member?: GuildMember;
  guild?: Guild;
  channel?: { name: string; id: string } | null;
  message?: Message;
  role?: Role;
  reaction?: MessageReaction;
  state?: VoiceState;
  interaction?: Interaction;
  guilds?: Collection<string, Guild>;
  // Generative Text Info
  duration?: number;
  generatedTextResponse?: string;
  prompt?: string;
  totalTime?: number;
  // Specific
  roleId?: string;
  userId?: string;
  // Error
  error?: Error | unknown;
  // Generative Info
  modelType?: string;
  modelName?: string;
  // Scrape Info
  url?: string;
  result?: unknown;
  // Transcribe Info
  audioUrl?: string;
  transcription?: string;
  cached?: boolean;
  // Caption Info
  hash?: string;
  imageUrl?: string;
  caption?: string;
}

type NamedChannel = { name: string; id: string };

/** Whom and what a line is about, once every source has had its say. */
interface LogSubject {
  client?: Client;
  user?: User;
  member?: GuildMember;
  guild?: Guild;
  channel?: NamedChannel | null;
  message?: Message;
}

function subjectOfReaction(reaction: MessageReaction): LogSubject {
  return {
    user: reaction.message.author ?? undefined,
    member: reaction.message.member ?? undefined,
    guild: reaction.message.guild ?? undefined,
    channel: reaction.message.channel as NamedChannel,
    message: reaction.message as Message,
    client: reaction.message.client,
  };
}

function subjectOfVoiceState(state: VoiceState): LogSubject {
  return {
    user: state.member?.user,
    member: state.member ?? undefined,
    guild: state.guild,
    channel: state.channel as NamedChannel | null,
    client: state.client,
  };
}

function subjectOfInteraction(interaction: Interaction): LogSubject {
  return {
    user: interaction.user,
    member: interaction.member as GuildMember | undefined,
    guild: interaction.guild ?? undefined,
    channel: interaction.channel as NamedChannel | null,
    client: interaction.client,
  };
}

function subjectOfMessage(message: Message): LogSubject {
  return {
    user: message.author,
    member: message.member ?? undefined,
    guild: message.guild ?? undefined,
    channel: message.channel as NamedChannel,
    client: message.client,
  };
}

/**
 * The later source wins, with its gaps too: a direct message has no
 * member, whatever an earlier source said.
 */
function resolveSubject({
  client,
  user,
  member,
  guild,
  channel,
  message,
  reaction,
  state,
  interaction,
}: GlobalFormatterParams): LogSubject {
  const subject: LogSubject = {};
  if (reaction) Object.assign(subject, subjectOfReaction(reaction));
  if (state) Object.assign(subject, subjectOfVoiceState(state));
  if (interaction) Object.assign(subject, subjectOfInteraction(interaction));
  if (message) Object.assign(subject, subjectOfMessage(message));

  if (member) {
    subject.user = member.user;
    subject.guild = member.guild;
  }
  if (client) {
    subject.client = client;
  }
  if (user) {
    subject.user = user;
    // If user is passed but member is not, make member undefined
    if (!member) {
      subject.member = undefined;
    }
  }
  if (member) {
    subject.member = member;
  }
  if (guild) {
    subject.guild = guild;
  }
  if (channel) {
    subject.channel = channel;
  }
  if (message) {
    subject.message = message;
  }
  return subject;
}

/** How many of each thing a server has; nothing for what it has none of. */
function describeGuildCounts(g: Guild): string {
  let log = "";
  // boosts
  if (g.premiumSubscriptionCount) {
    log += `\n      - (Boosts: ${g.premiumSubscriptionCount})`;
  }
  // channels
  if (g.channels.cache.size) {
    log += `\n      - (Channels: ${g.channels.cache.size})`;
  }
  // roles
  if (g.roles.cache.size) {
    log += `\n      - (Roles: ${g.roles.cache.size})`;
  }
  // emojis
  if (g.emojis.cache.size) {
    log += `\n      - (Emojis: ${g.emojis.cache.size})`;
  }
  // stickers
  if (g.stickers.cache.size) {
    log += `\n      - (Stickers: ${g.stickers.cache.size})`;
  }
  // commands
  if (g.commands.cache.size) {
    log += `\n      - (Commands: ${g.commands.cache.size})`;
  }
  // bans
  if (g.bans.cache.size) {
    log += `\n      - (Bans: ${g.bans.cache.size})`;
  }
  return log;
}

function describeGuildPeople(g: Guild): string {
  let log = "";
  // online members
  const onlineMembers = g.members.cache.filter(
    (m) =>
      m.presence &&
      m.presence.status &&
      (m.presence.status === "online" ||
        m.presence.status === "dnd" ||
        m.presence.status === "idle"),
  );
  if (onlineMembers.size) {
    log += `\n      - (Online Members: ${onlineMembers.size})`;
  }
  // bots
  const botMembers = g.members.cache.filter((m) => m.user.bot);
  if (botMembers.size) {
    log += `\n      - (Bots: ${botMembers.size})`;
  }
  return log;
}

function describeGuildSettings(g: Guild): string {
  let log = "";
  // verification level
  if (g.verificationLevel) {
    log += `\n      - (Verification Level: ${g.verificationLevel})`;
  }
  // locale
  if (g.preferredLocale) {
    log += `\n      - (Locale: ${g.preferredLocale})`;
  }
  // created at
  if (g.createdAt) {
    log += `\n      - (Created At: ${g.createdAt})`;
  }
  return log;
}

/** One server of the list, with what is known of it beneath. */
function describeGuild(g: Guild): string {
  let log = `\n    - ${utilities.getCombinedGuildInformationFromGuild(g, true)}`;
  // get member count if available
  if (g.memberCount) {
    log += `\n      - (Members: ${g.memberCount})`;
    log += describeGuildCounts(g);
    log += describeGuildPeople(g);
    log += describeGuildSettings(g);
  }
  return log;
}

/** The time, what happened, how long it took, and to which bot. */
function describeEvent(
  { logEmoji, logName, duration, guilds }: GlobalFormatterParams,
  client: Client | undefined,
): string {
  const combinedTimeInformation = utilities.getCombinedDateInformationFromDate(
    undefined,
    true,
  );
  let log = `${combinedTimeInformation}`;
  if (logEmoji) {
    log += `\n${logEmoji}`;
  }
  if (logName) {
    log += ` ${bold(slowBlink(logName))}`;
  }
  // Duration
  if (duration) {
    log += `\n    Duration: ${duration.toFixed(0)} ms`;
  }
  // Client and Guilds
  if (client) {
    log += `\n    Client: ${utilities.getCombinedNamesFromUserOrMember({ user: client.user }, true)}`;
  }
  if (guilds) {
    for (const g of guilds.values()) {
      log += describeGuild(g);
    }
  }
  return log;
}

/** Who did it, to which role, with which emoji, and where. */
function describeWhoAndWhere(
  { role, reaction, roleId, userId }: GlobalFormatterParams,
  { user, member, guild, channel }: LogSubject,
): string {
  const combinedNames = utilities.getCombinedNamesFromUserOrMember(
    { user, member },
    true,
  );
  const combinedGuildInformation =
    utilities.getCombinedGuildInformationFromGuild(guild ?? null, true);
  const combinedChannelInformation =
    utilities.getCombinedChannelInformationFromChannel(channel ?? null, true);
  const combinedEmojiInformation =
    utilities.getCombinedEmojiInformationFromReaction(reaction ?? null, true);
  const combinedRoleInformation = utilities.getCombinedRoleInformationFromRole(
    role ?? null,
    true,
  );

  let log = "";
  // User ID
  if (userId) {
    log += `\n    User ID: ${userId}`;
  }
  // Member or User
  if (combinedNames) {
    log += `\n    ${member ? `Member: ${combinedNames}` : `User: ${combinedNames}`}`;
  }
  // Role
  if (combinedRoleInformation) {
    log += `\n    Role: ${combinedRoleInformation}`;
  }
  if (roleId) {
    log += `\n    Role ID: ${roleId}`;
  }
  // Emoji
  if (combinedEmojiInformation) {
    log += `\n    Emoji: ${combinedEmojiInformation}`;
  }
  // Guild and Channel
  if (combinedGuildInformation) {
    log += `\n    Guild: ${combinedGuildInformation}`;
  }
  if (combinedChannelInformation) {
    log += `\n    Channel: ${combinedChannelInformation}`;
  }
  return log;
}

/** What a message says, set apart in white, and where to find it. */
function describeMessage(theMessage: Message): string[] {
  const logParts: string[] = [];
  if (theMessage.content) {
    logParts.push("\n    Message Content:");
    logParts.push(styles.white);
    logParts.push(`\n${theMessage.content}`);
    logParts.push(styles.reset);
  }
  if (theMessage.guild && theMessage.channel && theMessage.id) {
    logParts.push(
      `\n    Message URL: https://discord.com/channels/${theMessage.guild.id}/${theMessage.channel.id}/${theMessage.id}`,
    );
  }
  return logParts;
}

/** What was generated, scraped, transcribed or captioned, and what failed. */
function describeWork({
  modelType,
  modelName,
  url,
  result,
  audioUrl,
  transcription,
  cached,
  hash,
  imageUrl,
  caption,
  error,
}: GlobalFormatterParams): unknown[] {
  const logParts: unknown[] = [];
  // TEXT GENERATION INFO
  if (modelType) {
    logParts.push(`\n    Model Type: ${modelType}`);
  }
  if (modelName) {
    logParts.push(`\n    Model Name: ${modelName}`);
  }

  // SCRAPE INFO
  if (url) {
    logParts.push(`\n    URL: ${url}`);
  }
  if (result) {
    logParts.push("\n    Result:");
    logParts.push(result);
  }
  if (audioUrl) {
    logParts.push(`\n    Audio URL: ${audioUrl}`);
  }
  if (transcription) {
    logParts.push(`\n    Transcription:`);
    logParts.push(styles.white);
    logParts.push(`\n${transcription}`);
    logParts.push(styles.reset);
  }
  if (cached !== undefined) {
    logParts.push(`\n    Cached: ${styles.green}${cached}${styles.reset}`);
  }
  if (hash) {
    logParts.push(`\n    Hash: ${hash}`);
  }
  if (imageUrl) {
    logParts.push(`\n    Image URL: ${imageUrl}`);
  }
  if (caption) {
    logParts.push(`\n    Caption:`);
    logParts.push(styles.white);
    logParts.push(`\n${caption}`);
    logParts.push(styles.reset);
  }
  // Error
  if (error) {
    logParts.push("    Error:");
    logParts.push(error);
  }

  return logParts;
}

/** The arguments of one console call: texts, then results and errors as they are. */
export function formatLogParts(params: GlobalFormatterParams) {
  const subject = resolveSubject(params);
  const logParts: (string | unknown)[] = [
    describeEvent(params, subject.client) +
      describeWhoAndWhere(params, subject),
  ];
  if (subject.message) {
    logParts.push(...describeMessage(subject.message));
  }
  logParts.push(...describeWork(params));
  return logParts;
}
