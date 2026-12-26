import {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  StreamType,
} from "@discordjs/voice";
import type {
  VoiceConnection,
  AudioPlayer,
  AudioPlayerError,
  VoiceConnectionState,
  AudioResource,
} from "@discordjs/voice";
import play from "play-dl";
import type { YouTubeVideo } from "play-dl";
import ytdl from "@distube/ytdl-core";
import type ytdlTypes from "@distube/ytdl-core";
import {
  buildControls,
  createEmbed,
  updateEmbed,
} from "#root/services/youtube/NowPlayingPanel.ts";
import type { QueueItem } from "#root/services/youtube/NowPlayingPanel.ts";
import { startRecording } from "#root/services/youtube/VoiceRecorder.ts";
import utilities from "#root/utilities.ts";
import type { Client, Message, TextChannel, APIEmbed } from "discord.js";

let connection: VoiceConnection | null;
let player: AudioPlayer | null;
let queue: QueueItem[] = [];
let isQueueProcessing = false;
let currentVideo: YouTubeVideo | null = null; // Track the currently playing video
let nowPlayingMessage: Message | null = null; // Add this to track the now playing message
let updateInterval: ReturnType<typeof setInterval> | null = null; // Add this to track the update interval
// Panels are numbered as they are asked for: one that Discord delivers after
// its song ended, or after a newer one, is not the panel to keep up to date.
let panelsAsked = 0;
let panelShown = 0;
let volumeLevel = 5;
let currentMessage: Message | null = null; // Track the current message being processed

/** Post a notice; the songs play on whether or not Discord takes it. */
async function tryToPost<Posted>(
  posting: Promise<Posted>,
): Promise<Posted | null> {
  try {
    return await posting;
  } catch (error: unknown) {
    console.error("Failed to post a jukebox notice:", error);
    return null;
  }
}

class YouTubeService {
  static async processQueue(client: Client, message: Message) {
    if (queue.length === 0) {
      isQueueProcessing = false;
      return;
    }
    const { video, message: queueMessage } = queue.shift()!;
    currentVideo = video;
    currentMessage = queueMessage;
    try {
      // Join voice channel if not already connected
      if (!connection || connection.state.status === "disconnected") {
        connection = joinVoiceChannel({
          channelId: message.member!.voice.channel!.id,
          guildId: message.guild!.id,
          adapterCreator: message.guild!.voiceAdapterCreator,
        });
      }

      // Create player if not exists
      if (!player) {
        player = createAudioPlayer();
        connection.subscribe(player);
      }

      const info = await ytdl.getInfo(video.url);

      // if info.formats hasAudio
      // pick highest audioBitrate in info.formats
      if (
        !info.formats.some((format: ytdlTypes.videoFormat) => format.hasAudio)
      ) {
        await tryToPost(message.reply("No audio format found for this video!"));
        await YouTubeService.processQueue(client, message);
        return;
      }
      console.log("Audio format found!");
      const audioFormats = info.formats.filter(
        (format: ytdlTypes.videoFormat) => format.hasAudio,
      );
      const highestAudioBitrate = Math.max(
        ...audioFormats.map(
          (format: ytdlTypes.videoFormat) => format.audioBitrate ?? 0,
        ),
      );
      const selectedFormat = audioFormats.find(
        (format: ytdlTypes.videoFormat) =>
          format.audioBitrate === highestAudioBitrate,
      );

      const stream = ytdl(video.url, {
        filter: "audio",
        quality: selectedFormat?.itag,
        highWaterMark: 1,
        dlChunkSize: 0,
        requestOptions: {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            "Accept-Language": "en-US,en;q=0.9",
          },
          family: 4, // Force IPv4, or 6 for IPv6
        } as Record<string, unknown>,
      });

      const resource = createAudioResource(stream, {
        inputType: StreamType.Arbitrary,
        inlineVolume: true,
        metadata: video,
      });

      resource.volume?.setVolume(volumeLevel / 100);

      // Remove all previous listeners to avoid duplicates
      player.removeAllListeners();

      // Add error handler
      // The player goes idle right after it, which plays the next song.
      player.on("error", (error: AudioPlayerError) => {
        console.error("Player error:", error);
        void tryToPost(
          (message.channel as TextChannel).send(
            "An error occurred while streaming the song, now skipping to the next song...",
          ),
        );
      });

      player.on(AudioPlayerStatus.Idle, async () => {
        YouTubeService.closePanel();
        await YouTubeService.processQueue(client, message);
      });

      player.play(resource);

      await YouTubeService.showPanel(
        message.channel as TextChannel,
        YouTubeService.openingEmbed(video, queueMessage),
      );
    } catch (error: unknown) {
      console.error("Error processing queue:", error);
      void tryToPost(
        message.reply("An error occurred while processing the queue!"),
      );
      YouTubeService.closePanel();
      isQueueProcessing = false;
      connection?.destroy();
      connection = null;
    }
  }

  static async searchAndPlay(client: Client, message: Message) {
    if (!message.content.startsWith("!play ")) return;
    try {
      const permissions = message.member!.voice.channel!.permissionsFor(
        client.user!,
      );
      if (!permissions!.has(["Connect", "Speak"])) {
        return message.reply(
          "I need permissions to join and speak in your voice channel!",
        );
      }

      message.content = message.content.slice(6).trim(); // Remove '!play ' prefix

      let video: YouTubeVideo;

      if (
        message.content.includes("youtube.com/watch") ||
        message.content.includes("youtu.be/")
      ) {
        if (!ytdl.validateURL(message.content)) {
          return message.reply("Invalid YouTube URL!");
        }
        // Get video info using play-dl
        const basicInfo = await play.video_basic_info(message.content);
        video = basicInfo.video_details;
      } else {
        const query = message.content;
        if (!message.member!.voice.channel) {
          return message.reply("You need to be in a voice channel!");
        }
        const searchResults = await play.search(query, { limit: 1 });
        if (searchResults.length === 0) {
          return message.reply("No results found!");
        }

        video = searchResults[0];
      }

      const queueObject: QueueItem = {
        video,
        message,
      };
      queue.push(queueObject);

      // Add message when song is added to queue
      if (isQueueProcessing) {
        const _formatted = utilities.formatPlaybackTime(
          YouTubeService.getPlaybackDuration(),
        );

        // grab existing message embed and resend it with updated fields
        const existingEmbedData = YouTubeService.currentEmbed();
        const updatedEmbed: APIEmbed = {
          ...existingEmbedData,
          fields: [
            {
              name: "\u200b",
              value: `Volume: ${volumeLevel}%`,
            },
          ],
        };

        if (queue.length > 0) {
          const nextSongs = queue
            .map(
              (item: QueueItem, index: number) =>
                `${index + 1}. ${item.video.title} (${item.video.durationRaw})`,
            )
            .join("\n");
          updatedEmbed.fields!.push({
            name: "Up Next",
            value: nextSongs,
            inline: false,
          });
        }

        message.reply(
          `Added to queue: **${video.title}** (${video.durationRaw}) - Position #${queue.length}`,
        );
        await YouTubeService.showPanel(
          message.channel as TextChannel,
          updatedEmbed,
        );
      }

      if (!isQueueProcessing) {
        isQueueProcessing = true;
        await YouTubeService.processQueue(client, message);
      }
    } catch (error: unknown) {
      console.error("Error:", error);
      message.reply("An error occurred while searching/playing!");
    }
  }

  static async recordVoiceInVoiceChannel(client: Client, message: Message) {
    if (!message.content.startsWith("!record")) return;
    if (!message.member!.voice.channel) {
      return message.reply("You need to be in a voice channel!");
    }

    if (!connection || connection.state.status === "disconnected") {
      connection = joinVoiceChannel({
        channelId: message.member!.voice.channel.id,
        guildId: message.guild!.id,
        adapterCreator: message.guild!.voiceAdapterCreator,
        selfDeaf: false, // Important: bot needs to hear
      });
    }

    // Wait for connection to be ready
    await new Promise<void>((resolve: () => void) => {
      if (connection!.state.status === "ready") {
        resolve();
      } else {
        connection!.on(
          "stateChange",
          (oldState: VoiceConnectionState, newState: VoiceConnectionState) => {
            if (newState.status === "ready") {
              resolve();
            }
          },
        );
      }
    });

    return startRecording(client, message, connection!.receiver);
  }

  /** What a song's panel says when it opens. */
  static openingEmbed(video: YouTubeVideo, requestedIn: Message): APIEmbed {
    return createEmbed(video, requestedIn, { player, queue, volumeLevel });
  }

  /** What the panel says now, or would say when there is none. */
  static currentEmbed(): APIEmbed {
    return (
      nowPlayingMessage?.embeds[0].data ??
      YouTubeService.openingEmbed(currentVideo!, currentMessage!)
    );
  }

  /** Post a panel for the song that plays, and keep it up to date. */
  static async showPanel(channel: TextChannel, embed: APIEmbed) {
    const asked = ++panelsAsked;
    const posted = await tryToPost(channel.send({ embeds: [embed] }));
    if (!posted || asked <= panelShown) return;
    panelShown = asked;
    nowPlayingMessage = posted;
    YouTubeService.startUpdateInterval();
  }

  /** The song is over: its panel stands still, and so does one on its way. */
  static closePanel() {
    panelShown = panelsAsked;
    YouTubeService.stopUpdateInterval();
  }

  static startUpdateInterval() {
    if (updateInterval) {
      clearInterval(updateInterval);
      updateInterval = null;
    }

    const panel = nowPlayingMessage!;
    updateInterval = setInterval(() => {
      const view = { queue, volumeLevel };
      const updatedEmbed = updateEmbed(panel.embeds[0].data, {
        ...view,
        currentVideo: currentVideo!,
        currentMessage,
        playbackDuration: YouTubeService.getPlaybackDuration(),
      });
      const components = buildControls(player!.state.status, view);

      panel
        .edit({ embeds: [updatedEmbed], components })
        .catch((error: Error) => {
          console.error("Failed to update embed:", error);
          if (nowPlayingMessage === panel) YouTubeService.stopUpdateInterval();
        });
    }, 1000);
  }

  static stopUpdateInterval() {
    if (updateInterval) {
      clearInterval(updateInterval);
      updateInterval = null;
    }
    nowPlayingMessage = null;
  }

  static async stop(client: Client, message: Message) {
    if (!message.content.startsWith("!stop")) return;

    if (player) {
      player.stop();
    }
    if (connection) {
      connection.destroy();
      connection = null;
    }
    YouTubeService.closePanel();
    player = null;
    queue = [];
    isQueueProcessing = false;

    await message.reply("Stopped playing!");
  }

  static async next(client: Client, message: Message) {
    if (
      !message.content.startsWith("!skip") &&
      !message.content.startsWith("!next")
    )
      return;

    if (!player || queue.length === 0) {
      return message.reply(
        "No song is currently playing or the queue is empty!",
      );
    }

    // Stop current song and move to next
    player.stop();
  }

  static async pause(client: Client, message: Message) {
    if (!message.content.startsWith("!pause")) return;
    if (!player) return message.reply("No song is currently playing!");

    player.pause();
    await message.reply("Paused!");
  }

  static async resume(client: Client, message: Message) {
    if (!message.content.startsWith("!resume")) return;
    if (!player) return message.reply("No song is currently playing!");

    player.unpause();
    message.reply("Resumed!");
  }

  static async setVolume(client: Client, message: Message) {
    if (!message.content.startsWith("!volume ")) return;
    if (!player) return message.reply("No song is currently playing!");

    const args = message.content.split(" ");
    if (
      args.length !== 2 ||
      isNaN(Number(args[1])) ||
      Number(args[1]) < 0 ||
      Number(args[1]) > 100
    ) {
      return message.reply("Please provide a valid volume between 0 and 100.");
    }

    volumeLevel = parseInt(args[1], 10);

    // Get the current resource from the player
    if (
      player.state.status === AudioPlayerStatus.Playing &&
      player.state.resource.volume
    ) {
      player.state.resource.volume.setVolume(volumeLevel / 100);
      message.reply(`Volume set to ${volumeLevel}%`);

      // Create a completely new embed object
      const existingEmbedData = YouTubeService.currentEmbed();
      const updatedEmbed: APIEmbed = {
        ...existingEmbedData,
        fields: [
          {
            name: "\u200b",
            value: "\u200b",
          },
          {
            name: "\u200b",
            value: `Volume: ${volumeLevel}%`,
          },
        ],
      };

      if (queue.length > 0) {
        const nextSongs = queue
          .map(
            (item: QueueItem, index: number) =>
              `${index + 1}. ${item.video.title} (${item.video.durationRaw})`,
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

      await YouTubeService.showPanel(
        message.channel as TextChannel,
        updatedEmbed,
      );
    } else {
      message.reply("Cannot adjust volume at this time.");
    }
  }

  static async setVolumeByAmount(amount: number) {
    if (!player) return;
    volumeLevel = Math.max(0, Math.min(volumeLevel + amount, 100));
    if (player.state.status === AudioPlayerStatus.Playing) {
      player.state.resource.volume?.setVolume(volumeLevel / 100);
    }
    return volumeLevel;
  }

  static async buttonStop() {
    if (player) {
      player.stop();
    }
    if (connection) {
      connection.destroy();
      connection = null;
    }
    YouTubeService.closePanel();
    player = null;
    queue = [];
    isQueueProcessing = false;
  }
  static async buttonSkip() {
    if (!player || queue.length === 0) {
      return;
    }

    // Stop current song and move to next
    player.stop();
  }

  static async buttonPause() {
    if (!player) return;
    player.pause();
  }

  static async buttonResume() {
    if (!player) return;
    player.unpause();
  }

  static async buttonNext() {
    if (!player || queue.length === 0) {
      return;
    }

    // if player is paused, resume it
    if (player.state.status === AudioPlayerStatus.Paused) {
      player.unpause();
    }
    // Stop current song and move to next
    player.stop();
  }

  static async getCurrentTimePlayed(client: Client, message: Message) {
    if (!message.content.startsWith("!time")) return;
    if (!player) return message.reply("No song is currently playing!");

    const currentTime = YouTubeService.getPlaybackDuration();
    const metadata = YouTubeService.getPlayerMetadata();
    const totalDuration = metadata ? metadata.durationInSec * 1000 : 0;

    message.reply(
      `Current time: ${utilities.formatPlaybackTime(currentTime)} / ${utilities.formatPlaybackTime(totalDuration)}`,
    );
  }

  private static getPlaybackDuration(): number {
    if (player && "resource" in player.state && player.state.resource) {
      return (player.state.resource as AudioResource<YouTubeVideo>)
        .playbackDuration;
    }
    return 0;
  }

  private static getPlayerMetadata(): YouTubeVideo | null {
    if (player && "resource" in player.state && player.state.resource) {
      return (player.state.resource as AudioResource<YouTubeVideo>).metadata;
    }
    return null;
  }
}

export default YouTubeService;
