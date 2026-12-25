import type { ReplyDelivery } from "#root/services/discord/ReplyDelivery.ts";
import { sendReply } from "#root/services/discord/ReplySender.ts";
import utilities from "#root/utilities.ts";
import { WEB_ADDRESS } from "#root/utilities/strings.ts";
const { consoleLog } = utilities;
import config from "#root/config.ts";
import { ActivityType } from "discord.js";
import ScraperService from "#root/services/ScraperService.ts";
import LogFormatter from "#root/formatters/LogFormatter.ts";
import {
  Message,
  Guild,
  User,
  Client,
  TextChannel,
  GuildEmoji,
  type Interaction,
  GuildMember,
  Role,
  type PresenceStatusData,
} from "discord.js";
import MessageArchive from "#root/services/discord/MessageArchive.ts";
import ChannelAnalytics from "#root/services/discord/ChannelAnalytics.ts";
import { fetchMessages } from "#root/services/discord/ChannelMessages.ts";
import {
  onEventClientReady,
  onEventMessageCreate,
  onEventMessageUpdate,
  onEventMessageDelete,
  onEventMessageDeleteForget,
  onEventsOf,
  onEventGuildMemberAdd,
  onEventGuildMemberAvailable,
  onEventInteractionCreate,
  onEventPresenceUpdate,
  onEventVoiceStateUpdate,
  onEventChannelCreate,
  onEventAutoModerationActionExecution,
  onEventGuildMemberRemove,
  onEventGuildMemberUpdate,
} from "#root/services/discord/EventListeners.ts";
import { withLentContent } from "#root/services/discord/LentMessages.ts";
import { errorMessage } from "#root/services/discord/errors.ts";

const DiscordUtilityService = {
  // Bulk scraping/archival + Mongo persistence — implementation moved to
  // discord/MessageArchive.ts (R1 split); delegated here so existing
  // callers of the DiscordUtilityService facade keep working unchanged.
  fetchAndSaveAllServerMessages: MessageArchive.fetchAndSaveAllServerMessages,
  purgeDeletedMessagesForUsers: MessageArchive.purgeDeletedMessagesForUsers,
  backfillMediaArchive: MessageArchive.backfillMediaArchive,
  /**
   * Shared username sanitization: replaces spaces with underscores,
   * removes non-word characters.


   */
  _sanitizeUsername(name: string) {
    if (!name) return "default";
    return name.replace(/\s+/g, "_").replace(/[^\w]/gi, "") || "default";
  },
  getUsernameNoSpaces(message: Message) {
    const name =
      message?.author?.displayName ||
      message?.author?.username ||
      (message as Message & { user?: User })?.user?.username;
    return DiscordUtilityService._sanitizeUsername(name ?? "");
  },

  // Mongo message persistence — moved to discord/MessageArchive.ts (R1 split).
  saveMessageToMongo: MessageArchive.saveMessageToMongo,
  updateMessageInMongo: MessageArchive.updateMessageInMongo,
  syncReactionsToMongo: MessageArchive.syncReactionsToMongo,

  async extractAudioUrlsFromMessage(message: Message) {
    const audioUrls: string[] = [];
    if (message?.attachments?.size) {
      for (const attachment of message.attachments.values()) {
        const isAudio = attachment.contentType?.includes("audio/ogg");
        if (isAudio) {
          audioUrls.push(attachment.url);
        }
      }
    }
    return audioUrls;
  },
  async extractImageUrlsFromMessage(message: Message) {
    const imageUrls: string[] = [];
    // Attachments
    if (message?.attachments?.size) {
      for (const attachment of message.attachments.values()) {
        const isImage = attachment.contentType?.includes("image/");
        if (isImage) {
          imageUrls.push(attachment.url);
        }
      }
    }
    // Content
    if (message?.content) {
      // Process URLs in message content — every link at once (each is a
      // network round trip; in order they added up per message), results
      // kept in the order the links appear.
      const urls = message.content.match(new RegExp(WEB_ADDRESS, "g"));
      if (urls?.length) {
        const linkImageUrls = await Promise.all(
          urls.map(async (url: string) => {
            if (!url.startsWith("https://tenor.com/view/")) {
              return (await utilities.isImageUrl(url)) ? url : null;
            }
            const tenorImage = await ScraperService.scrapeTenor(url);
            if (tenorImage?.image) return tenorImage.image;
            console.warn(
              `⚠️ [extractImageUrlsFromMessage] Could not extract image from Tenor URL: ${url}`,
            );
            return null;
          }),
        );
        for (const imageUrl of linkImageUrls) {
          if (imageUrl) imageUrls.push(imageUrl);
        }
      }
    }

    return imageUrls;
  },
  async retrieveMessageReferenceFromMessage(message: Message) {
    let messageReference: Message | null;
    if (message?.reference && message.reference.messageId) {
      messageReference =
        message.channel.messages.cache.get(message.reference.messageId) ?? null;
      if (!messageReference) {
        try {
          messageReference = await message.channel.messages.fetch(
            message.reference.messageId,
          );
        } catch (error: unknown) {
          console.error("Error fetching message reference:", error);
        }
      }
    }
    // Discord's copy is blank when its content is withheld; a message
    // someone showed Lupos reads as they showed it.
    return withLentContent(messageReference!);
  },
  getDisplayNameFromUserOrMember({
    user,
    member,
  }: {
    user?: User;
    member?: GuildMember;
  }) {
    let displayName: string | null = null;
    if (user || member) {
      displayName = user?.displayName || member?.displayName || null;
    }
    return displayName;
  },
  getCleanUsernameFromUser(user: User) {
    // Replaces periods/hashes with underscores first, then delegates to shared sanitizer
    const raw = user?.username?.replace(/[.#]/g, "_");
    return DiscordUtilityService._sanitizeUsername(raw);
  },
  async getDisplayName(message: Message, userId: string) {
    let displayName: string | null = null;
    if (message && message.guild && userId) {
      const member = await DiscordUtilityService.retrieveMemberFromGuildById(
        message.guild,
        userId,
      );
      if (member) {
        displayName = member.displayName;
      } else {
        const user = await DiscordUtilityService.getUserFromClientAndId(
          message.client,
          userId,
        );
        if (user) {
          displayName = user.displayName;
        }
      }
    }
    return displayName;
  },
  /**
   * Resolve display name from a user object.
   * Priority: displayName → globalName → username.
   */
  getNameFromUser(user: User) {
    return user?.displayName || user?.globalName || user?.username || undefined;
  },
  getUserMentionFromMessage(message: Message) {
    if (message) {
      // Find out why author and why user are different
      const userId =
        message?.author?.id || (message as Message & { user?: User })?.user?.id;
      return `<@${userId}>`;
    }
  },
  getDiscordTagFromMessage(message: Message) {
    if (message) {
      const userTag =
        message?.author?.tag ||
        (message as Message & { user?: User })?.user?.tag;
      return userTag;
    }
  },
  async printOutAllRoles(client: Client) {
    // print out all roles in the order that they are in the server
    consoleLog("<", "printOutAllRoles");
    const guild = client.guilds.cache.get(config.GUILD_ID_PRIMARY!);
    if (!guild) return;
    const roles = guild.roles.cache;
    const orderedRoles = roles
      .sort((a, b) => a.rawPosition - b.rawPosition)
      .reverse();
    consoleLog(
      "=",
      `Printing out all roles in the order that they are in the server`,
    );
    for (const role of orderedRoles.values()) {
      console.log(`${role.name} - ${role.id}`);
    }
    consoleLog(">", "printOutAllRoles");
  },
  async printOutAllEmojis(client: Client) {
    consoleLog("<", "printOutAllEmojis");
    const guild = client.guilds.cache.get(config.GUILD_ID_PRIMARY!);
    if (!guild) return;
    const emojis = guild.emojis.cache;
    consoleLog("=", `Printing out all emojis in the server`);
    for (const emoji of emojis.values()) {
      console.log(`${emoji.name} - ${emoji.id}`);
    }
    consoleLog(">", "printOutAllEmojis");
  },
  async retrieveMemberFromGuildById(guild: Guild, userId: string) {
    if (guild && userId) {
      let member = guild.members.cache.get(userId);
      if (!member) {
        try {
          member = await guild.members.fetch(userId);
        } catch {
          return null;
        }
      }
      return member;
    }
  },
  // Canonical user-fetch: cache → fetch with optional force
  async getUserFromClientAndId(
    client: Client,
    userId: string,
    force: boolean = false,
  ) {
    let user = client.users.cache.get(userId);
    if (!user) {
      try {
        user = await client.users.fetch(userId, { force });
      } catch (error: unknown) {
        consoleLog(
          "!",
          `Could not fetch user with ID ${userId}. Error: ${errorMessage(error)}`,
        );
        return null;
      }
    }
    return user;
  },
  // Sync cache-only lookup (no fetch)
  getUserByClientAndId(client: Client, userId: string) {
    return client.users.cache.get(userId);
  },
  // Convenience wrapper for message context
  async getUserFromMessage(message: Message, force: boolean = false) {
    return DiscordUtilityService.getUserFromClientAndId(
      message.client,
      message.author.id,
      force,
    );
  },
  // Event Handlers
  onEventClientReady,
  onEventMessageCreate,
  onEventMessageUpdate,
  onEventMessageDelete,
  onEventMessageDeleteForget,
  onEventsOf,
  onEventGuildMemberAdd,
  onEventGuildMemberAvailable,
  onEventInteractionCreate,
  onEventPresenceUpdate,
  onEventVoiceStateUpdate,
  onEventChannelCreate,
  onEventAutoModerationActionExecution,
  onEventGuildMemberRemove,
  onEventGuildMemberUpdate,
  async getAllServerEmojisFromMessage(
    message: Message,
    format: "string" | "array" = "string",
  ) {
    // format can be: array, string
    if (message.guild?.emojis.cache.size) {
      const emojis = message.guild.emojis.cache.map((emoji: GuildEmoji) => {
        return {
          id: emoji.id,
          name: emoji.name,
          url: emoji.url,
        };
      });
      if (format === "array") {
        return emojis;
      } else if (format === "string") {
        return emojis
          .map(
            (emoji: { name: string; id: string }) =>
              `<${emoji.name}:${emoji.id}>`,
          )
          .join(", ");
      }
    } else {
      return [];
    }
  },
  // Special functions
  fetchMessages,
  async getOrFetchChannelByChannelId(client: Client, channelId: string) {
    let channel = client.channels.cache.get(channelId);
    if (!channel) {
      try {
        channel = (await client.channels.fetch(channelId)) ?? undefined;
      } catch (error: unknown) {
        consoleLog(
          "!",
          `Could not fetch channel with ID ${channelId}. Error: ${errorMessage(error)}`,
        );
        return null;
      }
    }
    return channel;
  },
  // User functions
  getBotName(client: Client) {
    return client.user?.tag;
  },
  setUserActivity(client: Client, message: string) {
    return client.user?.setActivity(message, { type: ActivityType.Custom });
  },
  // Channel functions
  getChannelById(client: Client, channelId: string) {
    return client.channels.cache.get(channelId);
  },
  getChannelName(client: Client, channelId: string) {
    return (client.channels.cache.get(channelId) as TextChannel | undefined)
      ?.name;
  },
  // Guilds functions
  getGuildById(client: Client, guildId: string) {
    return client.guilds.cache.get(guildId);
  },
  getAllGuilds(client: Client) {
    let guildsCollection:
      | import("discord.js").Collection<string, Guild>
      | undefined;
    if (client) {
      guildsCollection = client.guilds.cache;
    }
    return guildsCollection;
  },
  getNameFromItem(item: Message | Interaction) {
    const discordMessage = item as Message & { user?: User };
    return (
      discordMessage?.author?.displayName ||
      discordMessage?.author?.username ||
      discordMessage?.user?.globalName ||
      discordMessage?.user?.username
    );
  },
  // REST functions
  async patchBanner(client: Client, imageUrl: string) {
    return await client.rest.patch("/users/@me", {
      body: {
        banner:
          "data:image/gif;base64," + Buffer.from(imageUrl).toString("base64"),
      },
    });
  },
  async patchBannerFromImageUrl(client: Client, imageUrl: string) {
    return await client.rest.patch("/users/@me", {
      body: {
        banner:
          "data:image/gif;base64," +
          Buffer.from(await (await fetch(imageUrl)).bytes()).toString("base64"),
      },
    });
  },
  async getBannerFromUserId(client: Client, userId: string) {
    const getUser = (await client.rest.get(`/users/${userId}`)) as Record<
      string,
      unknown
    >;
    return getUser.banner;
  },
  // Typing functions
  async startTypingInterval(channel: TextChannel) {
    // Fire-and-forget — never await sendTyping(). Its promise can hang
    // indefinitely if discord.js's internal rate limit queue is stuck
    // (e.g., after a Discord API outage). Typing is cosmetic.
    channel.sendTyping().catch((error: Error) => {
      console.warn(
        `⚠️ [startTypingInterval] Initial sendTyping failed: ${error.message}`,
      );
    });
    // Refresh typing every 5s (Discord auto-clears after 10s)
    const sendTypingInterval = setInterval(() => {
      channel.sendTyping().catch((error: Error) => {
        // Self-clear so a dead channel doesn't spam failing requests —
        // and say so, otherwise "typing never shows" is undebuggable.
        console.warn(
          `⚠️ [startTypingInterval] sendTyping failed in #${channel.name}, stopping refresh: ${error.message}`,
        );
        if (sendTypingInterval) {
          clearInterval(sendTypingInterval);
        }
      });
    }, 5000);
    return sendTypingInterval;
  },
  clearTypingInterval(sendTypingInterval: NodeJS.Timeout) {
    if (sendTypingInterval) clearInterval(sendTypingInterval);
    return null;
  },
  // Message functions
  /**
   * Discord's per-attachment upload cap for the message's destination.
   * Bots inherit the guild's boost tier: 10 MB base, 50 MB at tier 2,
   * 100 MB at tier 3. DMs get the base cap.
   */
  getUploadLimitBytes(message: Message): number {
    const premiumTier = message.guild?.premiumTier ?? 0;
    const limitMegabytes = premiumTier >= 3 ? 100 : premiumTier >= 2 ? 50 : 10;
    return limitMegabytes * 1024 * 1024;
  },
  async sendMessageInChunks(
    sendOrReply: "send" | "reply",
    message: Message,
    generatedTextResponse: string | null,
    encodedImageDataBase64: Buffer | null,
    imagePrompt: string | null,
    audioRef?: string | null,
    videoUrl?: string | null,
    imageUrl?: string | null,
    delivery?: ReplyDelivery,
  ) {
    const sentMessages = await sendReply(
      message,
      {
        text: generatedTextResponse,
        image: encodedImageDataBase64,
        imagePrompt,
        audioRef,
        videoUrl,
        imageUrl,
      },
      {
        how: sendOrReply,
        uploadLimitBytes: DiscordUtilityService.getUploadLimitBytes(message),
        delivery,
      },
    );
    return { firstMessage: sentMessages[0], sentMessages };
  },
  // Utility functions — reports-mode analytics moved to
  // discord/ChannelAnalytics.ts (R1 split). These are thin wrappers rather
  // than bare property references because ChannelAnalytics imports
  // DiscordUtilityService back (for fetchMessages); deferring the property
  // access to call time keeps the circular import safe under any load order.
  async displayAllChannelActivity(client: Client) {
    return ChannelAnalytics.displayAllChannelActivity(client);
  },
  async calculateMessagesSentOnAveragePerDayInChannel(
    client: Client,
    channelId: string,
  ) {
    return ChannelAnalytics.calculateMessagesSentOnAveragePerDayInChannel(
      client,
      channelId,
    );
  },
  async addRoleToMember(member: GuildMember, roleId: string) {
    const guild = member.guild;
    const role = guild.roles.cache.find((role: Role) => role.id === roleId);

    try {
      if (
        !member.user.bot &&
        !member.roles.cache.some((r: Role) => r.id === roleId)
      ) {
        if (!role) return;
        await member.roles.add(role);
        console.log(...LogFormatter.roleAdded(member, role));
      }
    } catch (error: unknown) {
      if (!role) return;
      console.error(
        ...LogFormatter.roleFailedToAdd(
          member,
          role,
          error instanceof Error ? error : new Error(errorMessage(error)),
        ),
      );
    }
  },
  async removeRoleFromMember(member: GuildMember, roleId: string) {
    const guild = member.guild;
    const role = guild.roles.cache.find((role: Role) => role.id === roleId);

    try {
      if (
        !member.user.bot &&
        member.roles.cache.some((r: Role) => r.id === roleId)
      ) {
        if (!role) return;
        await member.roles.remove(role);
        console.log(...LogFormatter.roleRemoved(member, role));
      }
    } catch (error: unknown) {
      if (!role) return;
      console.error(
        ...LogFormatter.roleFailedToRemove(
          member.user.id,
          role,
          error instanceof Error ? error : new Error(errorMessage(error)),
        ),
      );
    }
  },
  async setUserStatus(client: Client, status: PresenceStatusData) {
    try {
      if (!client.user) return;
      await client.user.setStatus(status);
      console.log(`Set bot status to ${status}`);
    } catch (error: unknown) {
      console.error(
        `Failed to set bot status to ${status}:`,
        errorMessage(error),
      );
    }
  },
};

export default DiscordUtilityService;
