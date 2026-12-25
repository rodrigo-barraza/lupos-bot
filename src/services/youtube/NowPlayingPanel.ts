// ============================================================
// NowPlayingPanel: what the "now playing" message shows
// ============================================================
// Built from what the jukebox (YouTubeService) holds at that moment; nothing
// is kept here.
// ============================================================

import { AudioPlayerStatus } from "@discordjs/voice";
import type { AudioPlayer } from "@discordjs/voice";
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
import type { APIEmbed, Message } from "discord.js";
import type { YouTubeVideo } from "play-dl";

import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import utilities from "#root/utilities.ts";

export interface QueueItem {
  video: YouTubeVideo;
  message: Message;
}

/** What the jukebox plays, and what comes next. */
interface JukeboxView {
  player: AudioPlayer | null;
  queue: QueueItem[];
  volumeLevel: number;
}

/** The song that plays, how far it is, and who asked for it. */
interface PlayingView extends Omit<JukeboxView, "player"> {
  currentVideo: YouTubeVideo;
  currentMessage: Message | null;
  playbackDuration: number;
}

const statusStymbol = "▶";

/** The message a song opens with. */
export function createEmbed(
  video: YouTubeVideo,
  queueMessage: Message,
  { player, queue, volumeLevel }: JukeboxView,
) {
  const videoUrl = video.url;
  const videoTitle = video.title;
  const _videoDescription = video.description;
  const videoDuration = video.durationRaw;
  const _videoViews = video.views;
  const _channelName = video.channel?.name;
  const videoThumbnail = video.thumbnails[1]
    ? video.thumbnails[1].url
    : video.thumbnails[0].url;

  const _username = DiscordUtilityService.getNameFromItem(queueMessage);
  const _userProfilePicture = queueMessage.author.displayAvatarURL();

  let formatted = "0:00";
  if (
    player &&
    "resource" in player.state &&
    player.state.resource?.playbackDuration
  ) {
    formatted = utilities.formatPlaybackTime(
      player.state.resource.playbackDuration,
    );
  }

  // formatted message with embed
  const embed = {
    color: 0x0099ff,
    title: `Now Playing`,
    url: videoUrl,
    description: videoTitle,
    fields: [
      { name: "", value: "", inline: false },
      { name: "", value: `Volume: ${volumeLevel}%` },
    ],
    footer: {
      text: `${statusStymbol} ${formatted} / ${videoDuration}`,
    },
    author: {
      name: queueMessage.author.globalName || queueMessage.author.username,
      icon_url: queueMessage.author.displayAvatarURL(),
    },
    image: {
      url: videoThumbnail,
    },
  };

  // add a field with the name "Up Next:" and the value of all the next songs in the queue
  if (queue.length > 0) {
    const nextSongs = queue
      .map(
        (item: QueueItem, index: number) =>
          `${index + 1}. ${item.video.title} (${item.video.durationRaw})`,
      )
      .join("\n");
    embed.fields.push({
      name: "Up Next:",
      value: nextSongs,
      inline: false,
    });
  } else {
    embed.fields.push({
      name: "Up Next",
      value: "No songs in the queue.",
      inline: false,
    });
  }
  return embed;
}

/** The bar and the time of the song that plays. */
function buildProgress({
  currentVideo,
  playbackDuration,
  volumeLevel,
}: PlayingView): string {
  // empty bar with 45 spaces
  let progressBar = "░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░";
  let dividingLine = "───────────────────────────────────────────";

  let volumeBar = "░░░░░░░░░░░░";

  const progress = playbackDuration / (currentVideo.durationInSec * 1000);
  const filledLength = Math.floor(progress * progressBar.length);
  progressBar =
    progressBar.substring(0, filledLength).replace(/░/g, "█") +
    progressBar.substring(filledLength);

  const formatted = utilities.formatPlaybackTime(playbackDuration);

  dividingLine = dividingLine
    .slice(formatted.length)
    .slice(currentVideo.durationRaw.length);

  // replace volumeBar ░ with █ based on volumeLevel
  const volumeFilledLength = Math.floor((volumeLevel / 100) * volumeBar.length);
  volumeBar =
    volumeBar.substring(0, volumeFilledLength).replace(/░/g, "█") +
    volumeBar.substring(volumeFilledLength);

  const dox = `\`\`\`
${progressBar}
${formatted} ${dividingLine} ${currentVideo.durationRaw}
\`\`\``;

  const _vol = `\`\`\`
🔊 ${volumeBar} ${volumeLevel}%
\`\`\``;
  return dox;
}

/** The open message's embed, brought up to date. */
export function updateEmbed(
  existingEmbedData: APIEmbed,
  view: PlayingView,
): APIEmbed {
  const { currentMessage, queue, volumeLevel } = view;
  const dox = buildProgress(view);

  // Create a completely new embed object
  const updatedEmbed: APIEmbed = {
    ...existingEmbedData,
    fields: [
      {
        name: "\u200b",
        value: dox,
      },
      {
        name: "\u200b",
        value: `\`🔊 ${volumeLevel}% | Queue: ${queue.length} | Requested by @${currentMessage ? DiscordUtilityService.getNameFromItem(currentMessage) : "Unknown"}\``,
        inline: true,
      },
    ],
  };

  if (queue.length > 0) {
    const nextSongs = queue
      .map(
        (item: QueueItem, index: number) =>
          `\`${index + 1}. ${item.video.title} (${item.video.durationRaw}) @${DiscordUtilityService.getNameFromItem(item.message)}\``,
      )
      .join("\n");
    updatedEmbed.fields!.push({
      name: "Up Next",
      value: nextSongs,
      inline: false,
    });
  } else {
    updatedEmbed.fields!.push({
      name: "Up Next",
      value: "No songs in the queue.",
      inline: false,
    });
  }
  return updatedEmbed;
}

/** The buttons under it: skipping, pausing and the volume. */
export function buildControls(
  playerStatus: AudioPlayerStatus,
  { queue, volumeLevel }: Omit<JukeboxView, "player">,
): ActionRowBuilder<ButtonBuilder>[] {
  const actionRow = new ActionRowBuilder<ButtonBuilder>();
  // if is paused change button to resume

  const isThereANextSong = queue.length > 0;

  actionRow.addComponents(
    new ButtonBuilder()
      .setCustomId("empty")
      .setLabel("⠀⠀⠀⠀⠀⠀")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true),
  );
  actionRow.addComponents(
    new ButtonBuilder()
      .setCustomId("back")
      .setLabel("⏮️")
      .setStyle(ButtonStyle.Primary)
      .setDisabled(true),
  );
  if (
    playerStatus === AudioPlayerStatus.Playing ||
    playerStatus === AudioPlayerStatus.Buffering
  ) {
    actionRow.addComponents(
      new ButtonBuilder()
        .setCustomId("pause")
        .setLabel("⏸️")
        .setStyle(ButtonStyle.Primary),
    );
  } else {
    actionRow.addComponents(
      new ButtonBuilder()
        .setCustomId("resume")
        .setLabel("▶️")
        .setStyle(ButtonStyle.Primary),
    );
  }
  actionRow.addComponents(
    new ButtonBuilder()
      .setCustomId("next")
      .setLabel("⏭️")
      .setStyle(ButtonStyle.Primary)
      .setDisabled(!isThereANextSong),
  );
  actionRow.addComponents(
    new ButtonBuilder()
      .setCustomId("empty2")
      .setLabel("⠀⠀⠀⠀⠀⠀")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true),
  );
  const volumeRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId("empty3")
      .setLabel("⠀⠀")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true),
    new ButtonBuilder()
      .setCustomId("volumeDown")
      .setLabel("Volume Down ⬇️")
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId("volumeLevel")
      .setLabel(`🔊 ${volumeLevel.toString()}%`)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true),
    new ButtonBuilder()
      .setCustomId("volumeUp")
      .setLabel("⬆️ Volume Up")
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId("empty4")
      .setLabel("⠀⠀")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true),
  );
  return [actionRow, volumeRow];
}
