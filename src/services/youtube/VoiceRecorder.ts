// ============================================================
// VoiceRecorder: the next seconds of a voice channel, as one audio file
// ============================================================
// Everyone who speaks is recorded twice: into a file of their own, and into
// the mix that is posted when the recording ends. One recording at a time.
// ============================================================

import fs from "node:fs";
import path from "node:path";
import type { Readable, Transform } from "node:stream";

import { EndBehaviorType } from "@discordjs/voice";
import type { AudioReceiveStream, VoiceReceiver } from "@discordjs/voice";
import { AttachmentBuilder, EmbedBuilder } from "discord.js";
import type {
  Client,
  GuildMember,
  Message,
  VoiceBasedChannel,
} from "discord.js";
import prism from "prism-media";

import AudioMixer from "#root/services/youtube/AudioMixer.ts";

interface RecordingStreamEntry {
  opusStream: AudioReceiveStream;
  decoder: Transform;
  outputStream: fs.WriteStream;
  pcmPath: string;
  mp3Path: string;
}

/** The mix of one recording, and what the message that posts it says. */
interface FinishedRecording {
  client: Client;
  message: Message;
  replyMessage: Message;
  voiceChannel: VoiceBasedChannel;
  combinedPcmPath: string;
  combinedMp3Path: string;
}

const recordingStreams = new Map<string, RecordingStreamEntry>();
let isRecording = false;
let combinedStream: fs.WriteStream | null = null;
let audioMixer: AudioMixer | null = null;

async function convertToMp3(pcmPath: string, mp3Path: string) {
  const { default: ffmpeg } = await import("fluent-ffmpeg");

  console.log(`Converting PCM to MP3: ${pcmPath} -> ${mp3Path}`);

  return new Promise<string>(
    (resolve: (value: string) => void, reject: (reason: Error) => void) => {
      ffmpeg()
        .input(pcmPath)
        .inputOptions(["-f", "s16le", "-ar", "48000", "-ac", "2"])
        .output(mp3Path)
        .audioCodec("libmp3lame")
        .audioBitrate(128)
        .on("end", () => {
          console.log(`MP3 saved: ${mp3Path}`);
          fs.unlinkSync(pcmPath);
          resolve(mp3Path);
        })
        .on("error", (error: Error) => {
          console.error("FFmpeg error:", error);
          reject(error);
        })
        .run();
    },
  );
}

function createRecordingStream(
  receiver: VoiceReceiver,
  userId: string,
  recordingsDir: string,
) {
  if (recordingStreams.has(userId) || !isRecording) return;

  try {
    const opusStream = receiver.subscribe(userId, {
      end: {
        behavior: EndBehaviorType.AfterSilence,
        duration: 100,
      },
    });

    if (!opusStream) {
      console.log(`Failed to subscribe to user ${userId}`);
      return;
    }

    // Create a decoder to convert Opus to raw PCM
    const decoder = new prism.opus.Decoder({
      frameSize: 960,
      channels: 2,
      rate: 48000,
    });

    // Create a second decoder for the mixer (we need two separate streams)
    const mixerDecoder = new prism.opus.Decoder({
      frameSize: 960,
      channels: 2,
      rate: 48000,
    });

    const filename = `${userId}-${Date.now()}.pcm`;
    const pcmPath = path.join(recordingsDir, filename);
    const mp3Path = pcmPath.replace(".pcm", ".mp3");
    const outputStream = fs.createWriteStream(pcmPath);

    recordingStreams.set(userId, {
      opusStream,
      decoder,
      outputStream,
      pcmPath,
      mp3Path,
    });

    // Pipe to individual file
    (opusStream as Readable)
      .pipe(decoder)
      .pipe(outputStream)
      .on("finish", async () => {
        console.log(`Recording saved for user ${userId}`);
        const stats = fs.statSync(pcmPath);
        if (stats.size > 0) {
          try {
            await convertToMp3(pcmPath, mp3Path);
          } catch (error: unknown) {
            console.error(
              `Failed to convert recording for user ${userId}:`,
              error,
            );
          }
        } else {
          console.log(`Empty recording for user ${userId}, deleting...`);
          fs.unlinkSync(pcmPath);
        }
        recordingStreams.delete(userId);
      });

    // Also pipe to the mixer for combined recording
    if (audioMixer) {
      const mixerStream = receiver.subscribe(userId, {
        end: {
          behavior: EndBehaviorType.AfterSilence,
          duration: 100,
        },
      });

      if (mixerStream) {
        (mixerStream as Readable).pipe(mixerDecoder);
        audioMixer.addSource(userId, mixerDecoder);
      }
    }

    // Add error handling
    opusStream.on("error", (error: Error) => {
      console.error(`OpusStream error for user ${userId}:`, error);
      recordingStreams.delete(userId);
    });

    decoder.on("error", (error: Error) => {
      console.error(`Decoder error for user ${userId}:`, error);
      recordingStreams.delete(userId);
    });

    outputStream.on("error", (error: Error) => {
      console.error(`Output stream error for user ${userId}:`, error);
      recordingStreams.delete(userId);
    });
  } catch (error: unknown) {
    console.error(`Error creating recording stream for user ${userId}:`, error);
  }
}

/** Stop all active recordings. */
function stopRecordingStreams() {
  for (const [_userId, streams] of recordingStreams) {
    if (streams.opusStream && !streams.opusStream.destroyed) {
      streams.opusStream.destroy();
    }
    if (streams.decoder) {
      streams.decoder.destroy();
    }
    if (streams.outputStream) {
      streams.outputStream.end();
    }
  }
  recordingStreams.clear();
}

/** Convert the mix and put it into the reply, or drop it when it is empty. */
async function postCombinedRecording({
  client,
  message,
  replyMessage,
  voiceChannel,
  combinedPcmPath,
  combinedMp3Path,
}: FinishedRecording) {
  const stats = fs.statSync(combinedPcmPath);
  if (stats.size > 0) {
    try {
      await convertToMp3(combinedPcmPath, combinedMp3Path);

      let userTags = voiceChannel.members
        .map((member: GuildMember) => `<@${member.user.id}>`)
        .join(", ")
        .replace(`<@${client.user!.id}>`, "");
      // if there is only two users, remove the comma
      if (userTags.endsWith(", ")) {
        userTags = userTags.slice(0, -2);
      }

      const attachment = new AttachmentBuilder(combinedMp3Path);
      const embed = new EmbedBuilder()
        .setTitle("Audio Recording")
        .setDescription(
          `Requested by <@${message.author.id}> in <#${voiceChannel.id}>`,
        )
        .addFields({
          name: "Users Recorded",
          value: userTags || "No users recorded",
        })
        .setColor("#00FF00");

      await replyMessage.edit({
        content: "",
        embeds: [embed],
        files: [attachment],
      });
    } catch (error: unknown) {
      console.error("Failed to convert combined recording:", error);
    }
  } else {
    fs.unlinkSync(combinedPcmPath);
  }
}

/** Record everyone in the author's voice channel, and post what was said. */
export async function startRecording(
  client: Client,
  message: Message,
  receiver: VoiceReceiver,
) {
  // Create recordings directory if it doesn't exist
  const recordingsDir = path.join(import.meta.dirname, "../../recordings");
  if (!fs.existsSync(recordingsDir)) {
    fs.mkdirSync(recordingsDir, { recursive: true });
  }

  // Create combined recording stream
  const combinedFilename = `combined-${Date.now()}.pcm`;
  const combinedPcmPath = path.join(recordingsDir, combinedFilename);
  const combinedMp3Path = combinedPcmPath.replace(".pcm", ".mp3");
  combinedStream = fs.createWriteStream(combinedPcmPath);
  audioMixer = new AudioMixer(combinedStream);

  // Listen for when user starts speaking
  receiver.speaking.on("start", (userId: string) => {
    if (isRecording) {
      createRecordingStream(receiver, userId, recordingsDir);
    }
  });

  isRecording = true;

  // Start recording for all users currently in the voice channel
  const voiceChannel = message.member!.voice.channel!;
  voiceChannel.members.forEach((member: GuildMember) => {
    if (!member.user.bot) {
      // Don't record bots
      createRecordingStream(receiver, member.id, recordingsDir);
    }
  });

  const replyMessage = await message.reply(
    "🔴 Recording started for the next **5 seconds**!",
  );

  setTimeout(() => {
    if (isRecording) {
      isRecording = false;

      stopRecordingStreams();

      // Stop the audio mixer and convert combined file
      if (audioMixer) {
        audioMixer.destroy();
        audioMixer = null;

        // Wait a bit for the stream to finish writing
        setTimeout(
          () =>
            postCombinedRecording({
              client,
              message,
              replyMessage,
              voiceChannel,
              combinedPcmPath,
              combinedMp3Path,
            }),
          1000,
        );
      }
    }
  }, 5000); // 30 seconds
}
