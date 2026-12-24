// ============================================================
// PresenceTracker — Presence Update & Streaming Notifications
// ============================================================
// Handles Discord `presenceUpdate` events to:
// 1. Track game activity and streams in MongoDB (PresencePanels reads them)
// 2. Auto-assign game roles based on activity name
// 3. Post streaming notifications for Twitch in #streamers
// ============================================================

import type { Client, GuildMember, Presence, TextChannel, User } from "discord.js";
import type { Db } from "mongodb";
import {
  ActivityType,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  escapeMarkdown,
} from "discord.js";
import config from "#root/config.ts";
import { GAME_ROLE_MAPPINGS, MONGO_DB_NAME } from "#root/constants.ts";
import { rolesVideogames } from "#root/arrays/roles.ts";
import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import ScraperService from "#root/services/ScraperService.ts";
import MongoService from "#root/services/MongoService.ts";
import LogFormatter from "#root/formatters/LogFormatter.ts";

const NOTIFY_AGAIN_AFTER_MS = 3 * 60 * 60 * 1000;

interface Stream {
  url: string;
  platform: string;
  /** The game, else the stream's title; "" when Discord names neither. */
  activityName: string;
}

/**
 * The stream a presence shows, or null. A streaming activity is named
 * after its platform ("Twitch"); what is being streamed is its state.
 */
function findStream(presence: Presence | null): Stream | null {
  const activity = presence?.activities.find(
    ({ type }) => type === ActivityType.Streaming,
  );
  if (!activity) return null;
  const url = activity.url ?? "";
  return {
    url,
    platform: /\byoutu(\.be|be\.com)\b/i.test(url) ? "YouTube" : "Twitch",
    activityName: activity.state || activity.details || "",
  };
}

function isPlaying(presence: Presence | null, gameName: string): boolean {
  return Boolean(
    presence?.activities.some(
      ({ type, name }) => type === ActivityType.Playing && name === gameName,
    ),
  );
}

/** Gives the member the role of every game this name stands for. */
async function assignGameRoles(member: GuildMember, gameName: string) {
  for (const mapping of GAME_ROLE_MAPPINGS) {
    if (!gameName.toLowerCase().includes(mapping.activityName)) continue;
    const roleId = rolesVideogames.find(
      (role: { name: string; id: string; emojiId: string }) => role.name.toLowerCase() === mapping.roleName,
    )?.id;
    if (roleId) await DiscordUtilityService.addRoleToMember(member, roleId);
  }
}

/**
 * Counts a game when it is started — not on each later presence update,
 * which any change of status sends — and assigns the activity roles.
 */
async function trackActivities(db: Db, oldPresence: Presence | null, newPresence: Presence) {
  const member = newPresence.member!;
  for (const { type, name } of newPresence.activities) {
    if (type === ActivityType.Playing) {
      if (!isPlaying(oldPresence, name)) {
        await db
          .collection("GameActivity")
          .updateOne({ name }, { $inc: { count: 1 } }, { upsert: true });
      }
      await assignGameRoles(member, name);
    }
    if (type === ActivityType.Listening) {
      await DiscordUtilityService.addRoleToMember(member, config.ROLE_ID_SPOTIFY_LISTENER || "");
    }
  }
}

/**
 * Marks a member's stream as over. Their last presence says whether there
 * was one; without it (first seen since a restart) Mongo is asked.
 */
async function endStream(db: Db, oldPresence: Presence | null, userId: string) {
  if (oldPresence && !findStream(oldPresence)) return;
  await db
    .collection("ActiveStreamers")
    .updateOne({ userId, isStreaming: true }, { $set: { isStreaming: false } });
}

/** Records the stream; true when it is new enough to be announced. */
async function recordStream(db: Db, user: User, stream: Stream): Promise<boolean> {
  const previous = await db.collection("ActiveStreamers").findOneAndUpdate(
    { userId: user.id },
    {
      $set: {
        userId: user.id,
        userName: user.username,
        streamingUrl: stream.url,
        activityName: stream.activityName,
        isStreaming: true,
        timestamp: new Date(),
      },
    },
    {
      upsert: true,
      returnDocument: "before", // Returns the document before update (or null if inserted)
    },
  );
  return (
    !previous ||
    new Date(previous.timestamp as string | number | Date).getTime() <
      Date.now() - NOTIFY_AGAIN_AFTER_MS
  );
}

function buildStreamEmbed(
  user: User,
  stream: Stream,
  metadata: { image?: string; description?: string } | null | undefined,
): EmbedBuilder {
  const topic = stream.activityName ? ` **${escapeMarkdown(stream.activityName)}**` : "";
  const embed = new EmbedBuilder()
    .setAuthor({
      name: `${user.username} is now live on ${stream.platform}!`,
      iconURL: user.displayAvatarURL(),
    })
    .setURL(stream.url)
    .setDescription(`<@${user.id}> is streaming${topic}`)
    .setColor("#57F287")
    .setTimestamp();

  // Add thumbnail if available
  if (metadata?.image) {
    embed.setThumbnail(metadata.image);
  }

  // Add title from description (max 256 characters)
  if (metadata?.description) {
    const title =
      metadata.description.length > 256
        ? metadata.description.substring(0, 253) + "..."
        : metadata.description;
    embed.setTitle(title);
  }
  return embed;
}

async function announceStream(client: Client, presence: Presence, stream: Stream) {
  const metadata = await ScraperService.scrapeTwitchUrl(stream.url);
  await DiscordUtilityService.addRoleToMember(presence.member!, config.ROLE_ID_STREAMER || "");

  const streamingChannel = DiscordUtilityService.getChannelById(
    client,
    config.CHANNEL_ID_STREAMERS || "",
  ) as TextChannel | undefined;
  if (!streamingChannel) {
    console.error(`Streaming channel with ID ${config.CHANNEL_ID_STREAMERS} not found`);
    return;
  }

  const buttonWatchStream = new ButtonBuilder()
    .setLabel("Watch Stream")
    .setStyle(ButtonStyle.Link)
    .setURL(stream.url);
  await streamingChannel.send({
    embeds: [buildStreamEmbed(presence.user!, stream, metadata)],
    components: [new ActionRowBuilder<ButtonBuilder>().addComponents(buttonWatchStream)],
  });
}

/**
 * Handle a presence update event — track activity, assign roles,
 * and post streaming notifications.
 */
async function handlePresenceUpdate(client: Client, oldPresence: Presence | null, newPresence: Presence) {
  const mongo = MongoService.getClient("local");
  if (!mongo) return;
  if (!newPresence.guild || !newPresence.member) return;
  if (newPresence.guild.id !== config.GUILD_ID_PRIMARY) return;

  try {
    const db = mongo.db(MONGO_DB_NAME);
    const user = newPresence.user!;
    await trackActivities(db, oldPresence, newPresence);

    const stream = findStream(newPresence);
    if (!stream) {
      await endStream(db, oldPresence, user.id);
      return;
    }
    const isNews = await recordStream(db, user, stream);
    if (isNews && stream.url) await announceStream(client, newPresence, stream);
  } catch (error: unknown) {
    console.error(...LogFormatter.error("luposOnPresenceUpdate", error as Error));
  }
}

export default { handlePresenceUpdate };
