// ============================================================
// transformedTypes — the shapes Discord objects are archived in
// ============================================================
// What the functions of transformers.ts make of them.
// ============================================================

export interface TransformedUserPrimaryGuild {
  badge: string | null | undefined;
  identityEnabled: boolean | null | undefined;
  identityGuildId: string | null | undefined;
  tag: string | null | undefined;
}

export interface TransformedUserConcise {
  displayName: string;
  globalName: string | null;
  id: string;
  tag: string;
  username: string;
}

export interface TransformedUserFull extends TransformedUserConcise {
  accentColor: number | null | undefined;
  avatar: string | null;
  avatarDecorationData: import("discord.js").AvatarDecorationData | null;
  banner: string | null | undefined;
  bot: boolean;
  createdAt: Date;
  createdTimestamp: number;
  defaultAvatarURL: string;
  discriminator: string;
  dmChannelId: string | null;
  flags: import("discord.js").UserFlagsBitField | null;
  hexAccentColor: string | null | undefined;
  partial: false;
  primaryGuild: TransformedUserPrimaryGuild;
  system: boolean;
}

export type TransformedUser = TransformedUserFull | TransformedUserConcise;

export interface TransformedRole {
  color: number;
  colors?: {
    primaryColor: number;
    secondaryColor: number | null;
    tertiaryColor: number | null;
  };
  createdAt: Date;
  createdTimestamp: number;
  deletable: boolean | undefined;
  guildId: string | undefined;
  hoist: boolean;
  id: string;
  managed: boolean;
  name: string;
  position: number;
  flags: import("discord.js").RoleFlagsBitField;
  permissions: import("discord.js").PermissionsBitField;
  mentionable: boolean;
  mention: string | undefined;
  hexColor: string;
  iconURL: string | null;
  url: string | undefined;
}

export interface TransformedAttachment {
  contentType: string | null;
  description: string | null;
  duration: number | null;
  ephemeral: boolean;
  flags: import("discord.js").AttachmentFlagsBitField;
  height: number | null;
  id: string;
  name: string;
  proxyURL: string;
  size: number;
  spoiler: boolean;
  title: string | null;
  url: string;
  waveform: string | null;
  width: number | null;
}

export interface TransformedGuild {
  id: string;
  name: string;
  icon?: string;
  banner?: string;
  splash?: string;
}

export interface TransformedActivity {
  name: string;
  state: string | null;
  type: import("discord.js").ActivityType;
  url: string | null;
}

export interface TransformedPresence {
  activities: (TransformedActivity | undefined)[];
  clientStatus: import("discord.js").ClientPresenceStatusData | null;
  guild: TransformedGuild | undefined;
  member: TransformedMember | undefined;
  status: import("discord.js").PresenceStatus;
  user: TransformedUser | undefined;
  userId: string;
}

export interface TransformedVoice {
  channel: TransformedTextChannel | null;
  channelId: string | null;
  deaf: boolean | null;
  guild: TransformedGuild | undefined;
  mute: boolean | null;
  requestToSpeakTimestamp: number | null;
  selfDeaf: boolean | null;
  selfMute: boolean | null;
  selfVideo: boolean | null;
  serverDeaf: boolean | null;
  serverMute: boolean | null;
  sessionId: string | null;
  streaming: boolean | null;
  suppress: boolean | null;
}

export interface TransformedMemberConcise {
  id: string;
  displayName: string;
  displayHexColor: string;
  nickname: string | null;
  joinedAt: Date | null;
  joinedTimestamp: number | null;
  avatar: string | null;
  roleColors?: {
    primary: string;
    secondary: string | null;
    tertiary: string | null;
  };
}

export interface TransformedMemberFull extends TransformedMemberConcise {
  avatarDecorationData: import("discord.js").AvatarDecorationData | null;
  bannable: boolean;
  banner: string | null;
  communicationDisabledUntil: Date | null;
  communicationDisabledUntilTimestamp: number | null;
  displayColor: number;
  flags: import("discord.js").GuildMemberFlagsBitField;
  guild: TransformedGuild | undefined;
  kickable: boolean;
  manageable: boolean;
  moderatable: boolean;
  partial: boolean;
  pending: boolean;
  permissions: import("discord.js").PermissionsString[];
  premiumSince: Date | null;
  premiumSinceTimestamp: number | null;
  presence: TransformedPresence | undefined;
  roles: TransformedRole[];
  user: TransformedUser | undefined;
  voice: TransformedVoice | undefined;
}

export type TransformedMember =
  | TransformedMemberFull
  | TransformedMemberConcise;

export interface TransformedEmbed {
  author: import("discord.js").EmbedAuthorData | null;
  color: number | null;
  data: import("discord.js").APIEmbed;
  description: string | null;
  fields: import("discord.js").APIEmbedField[];
  footer: import("discord.js").EmbedFooterData | null;
  hexColor: string | null;
  image: import("discord.js").EmbedAssetData | null;
  length: number;
  provider: import("discord.js").APIEmbedProvider | null;
  thumbnail: import("discord.js").EmbedAssetData | null;
  timestamp: string | null;
  title: string | null;
  url: string | null;
  video: import("discord.js").EmbedAssetData | null;
}

export interface TransformedEmoji {
  animated: boolean | null;
  createdAt: Date | null;
  createdTimestamp: number | null;
  id: string | null;
  identifier: string;
  name: string | null;
  imageUrl: string | null;
}

export interface TransformedReaction {
  count: number | null;
  countDetails: { burst: number; normal: number };
  emoji: TransformedEmoji | undefined;
  users: (TransformedUser | undefined)[];
}

export interface TransformedSticker {
  available: boolean | null;
  createdAt: Date;
  createdTimestamp: number;
  description: string | null;
  guild: TransformedGuild | undefined;
  guildId: string | null;
  id: string;
  name: string;
  packId: string | null;
  partial: boolean;
  sortValue: number | null;
  tags: string | null;
  type: import("discord.js").StickerType | null;
  url: string;
  user: TransformedUser | undefined;
}

export interface TransformedPoll {
  allowMultiselect: boolean;
  answers: {
    emoji: TransformedEmoji | null;
    id: number;
    partial: boolean;
    text: string | null;
    voteCount: number;
  }[];
  expiresAt: Date | null;
  expiresTimestamp: number | null;
  layoutType: import("discord.js").PollLayoutType;
  question: import("discord.js").PollQuestionMedia;
  resultsFinalized: boolean;
}

export interface TransformedTextChannel {
  createdAt: Date | null;
  createdTimestamp: number | null;
  defaultAutoArchiveDuration:
    | import("discord.js").ThreadAutoArchiveDuration
    | null
    | undefined;
  defaultThreadRateLimitPerUser: number | null;
  deletable: boolean;
  flags: Readonly<import("discord.js").ChannelFlagsBitField>;
  guild: TransformedGuild | undefined;
  guildId: string;
  id: string;
  lastMessageId: string | null;
  lastPinAt: Date | null;
  lastPinTimestamp: number | null;
  manageable: boolean;
  name: string;
  nsfw: boolean;
  parentId: string | null;
  parentName: string | null;
  partial: false;
  permissionsLocked: boolean | null;
  position: number;
  rateLimitPerUser: number;
  rawPosition: number;
  topic: string | null;
  type: import("discord.js").ChannelType;
  url: string;
  viewable: boolean;
}

export interface TransformedMessageMentions {
  channels: (TransformedTextChannel | undefined)[];
  everyone: boolean;
  guild: TransformedGuild | null | undefined;
  members: (TransformedMember | undefined)[];
  parsedUsers: (TransformedUser | undefined)[];
  roles: TransformedRole[];
  users: (TransformedUser | undefined)[];
}

export interface TransformedMessageSnapshot {
  id: string | null;
  channelId: string | null;
  author: TransformedUser | undefined;
  content: string | null;
  createdAt: Date | null;
  editedAt: Date | null;
  flags: Readonly<import("discord.js").MessageFlagsBitField>;
  mentions: TransformedMessageMentions | undefined;
  attachments: (TransformedAttachment | undefined)[];
  embeds: TransformedEmbed[];
  components: import("discord.js").APIMessageTopLevelComponent[];
  stickers: (TransformedSticker | undefined)[];
}

export interface TransformedMessageInteraction {
  id: string;
  type: import("discord.js").InteractionType;
  commandName: string;
  user: TransformedUser | undefined;
}

export interface TransformedMessageInteractionMetadata {
  id: string;
  type: import("discord.js").InteractionType;
  user: TransformedUser | undefined;
  authorizingIntegrationOwners: import("discord.js").APIAuthorizingIntegrationOwnersMap;
  originalResponseMessageId: string | null;
  interactedMessageId: string | null;
  triggeringInteractionMetadata: TransformedMessageInteractionMetadata | null;
}

export interface TransformedMessage {
  activity: import("discord.js").MessageActivity | null;
  applicationId: string | null;
  attachments: (TransformedAttachment | undefined)[];
  author: TransformedUser | undefined;
  bulkDeletable: boolean;
  call: import("discord.js").MessageCall | null;
  channel: TransformedTextChannel | undefined;
  channelId: string;
  cleanContent: string;
  components: import("discord.js").APIMessageTopLevelComponent[];
  content: string;
  createdAt: Date;
  createdTimestamp: number;
  crosspostable: boolean;
  deletable: boolean;
  editable: boolean;
  editedAt: Date | null;
  editedTimestamp: number | null;
  embeds: TransformedEmbed[];
  flags: Readonly<import("discord.js").MessageFlagsBitField>;
  guild: TransformedGuild | undefined;
  guildId: string | null;
  hasThread: boolean;
  id: string;
  interaction: TransformedMessageInteraction | null;
  interactionMetadata: TransformedMessageInteractionMetadata | null;
  member: TransformedMember | undefined;
  mentions: TransformedMessageMentions | undefined;
  messageSnapshots: (TransformedMessageSnapshot | undefined)[] | undefined;
  nonce: number | string | null;
  partial: false;
  pinnable: boolean;
  pinned: boolean;
  poll: TransformedPoll | undefined;
  position: number | null;
  reactions: (TransformedReaction | undefined)[];
  reference: import("discord.js").MessageReference | null;
  roleSubscriptionData: { id: unknown } | null;
  stickers: (TransformedSticker | undefined)[] | undefined;
  system: boolean;
  tts: boolean;
  type: import("discord.js").MessageType;
  url: string;
  webhookId: string | null;
  mediaArchive?: Record<string, unknown>;
  isDeleted?: boolean;
  deletedAt?: Date;
  [key: string]: unknown;
}
