// ============================================================
// ExtractionLookups — what has to be asked about the messages
// ============================================================
// The first pass over the window starts every lookup at once: the links,
// captions, voice transcriptions and replied-to messages. Then they are
// waited for together and sorted into the extraction's collections. One
// that fails leaves its message without that part.
// ============================================================

import { Collection } from "discord.js";
import type { Message } from "discord.js";

import LogFormatter from "#root/formatters/LogFormatter.ts";
import AIService from "#root/services/AIService.ts";
import type { TranscriptionMapObject } from "#root/services/AIService.ts";
import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import type {
  ExtractedContent,
  Extraction,
  MessageProcessingData,
} from "#root/services/discord/Extraction.ts";
import { withLentContent } from "#root/services/discord/LentMessages.ts";
import {
  collectStickerPart,
  describePictures,
  extractEmojisFromAllMessage,
} from "#root/services/discord/MessagePictures.ts";
import { avatarUrlOf } from "#root/utilities/discord-format.ts";
import { prefetch } from "#root/utilities/PromiseMemo.ts";

/** The function the success lines in the log are about. */
const functionName = "extractContentFromMessages";

/** The lookups under way, and the messages they are for. */
export interface PendingLookups {
  messages: MessageProcessingData[];
  emojis: {
    messageId: string;
    promise: Promise<Collection<string, unknown>>;
  }[];
  audio: {
    message: Message;
    promise: Promise<{
      transcriptionsMap: Map<string, TranscriptionMapObject>;
    }>;
  }[];
  images: {
    message: Message;
    promise: ReturnType<typeof describePictures>;
  }[];
  replies: {
    messageId: string;
    referenceId: string;
    promise: Promise<Message | void | null>;
  }[];
  // Link probes (is this URL an image? which GIF is this Tenor page?)
  // are network round trips; they run concurrently and each message's
  // captions start as soon as its own links are resolved.
  linkProbes: Promise<string[]>[];
}

/** Where a message stands among those its author sent in a row. */
interface SequencePosition {
  xOfY: number;
  total: number;
}

/** By index in the window; the bot's own messages have no place. */
function sequencePositions(
  recentXMessages: Message[],
  botId: string,
): Map<number, SequencePosition> {
  const messageSequenceInfo = new Map<number, SequencePosition>();
  let currentSequenceAuthor: string | null = null;
  let currentSequenceMessages: number[] = [];

  const finalizeSequence = () => {
    const total = currentSequenceMessages.length;
    for (const [position, msgIndex] of currentSequenceMessages.entries()) {
      messageSequenceInfo.set(msgIndex, { xOfY: position + 1, total });
    }
  };

  for (let i = 0; i < recentXMessages.length; i++) {
    const message = recentXMessages[i];
    const isBot = message.author.id === botId;

    if (isBot) {
      // If we had a sequence going, finalize it
      finalizeSequence();
      // Reset for bot message
      currentSequenceAuthor = null;
      currentSequenceMessages = [];
      // Bot messages don't get sequence info
      messageSequenceInfo.set(i, { xOfY: 0, total: 0 });
    } else if (message.author.id !== currentSequenceAuthor) {
      // New author - finalize previous sequence if exists
      finalizeSequence();
      // Start new sequence
      currentSequenceAuthor = message.author.id;
      currentSequenceMessages = [i];
    } else {
      // Same author - continue sequence
      currentSequenceMessages.push(i);
    }
  }

  // Finalize the last sequence if it exists
  finalizeSequence();
  return messageSequenceInfo;
}

/** Queue IMAGE captions for a message once its image URLs are known. */
function queueImageCaptions(
  { askedFor, localMongo, seen }: Extraction,
  pending: PendingLookups,
  recentMessage: Message,
): void {
  const imageUrlsPromise =
    DiscordUtilityService.extractImageUrlsFromMessage(recentMessage);
  pending.linkProbes.push(imageUrlsPromise);
  pending.images.push({
    message: recentMessage,
    promise: imageUrlsPromise.then((imageUrls) =>
      describePictures(imageUrls, localMongo, {
        ...askedFor,
        shown: seen.has(recentMessage.id),
      }),
    ),
  });
}

/**
 * Queue reply fetching — a message replied to from inside the
 * fetched history is already in hand (and the history fetch itself
 * evicts the newest messages from discord.js's 200-per-channel
 * cache, so the cache would miss and cost a REST call each).
 */
function queueReply(
  { message, recentMessages }: Extraction,
  pending: PendingLookups,
  messageData: MessageProcessingData,
): void {
  const { recentMessage } = messageData;
  if (!recentMessage.reference?.messageId) return;
  const channel = recentMessage.channel || message.channel;
  const repliedMessage =
    recentMessages.get(recentMessage.reference.messageId) ??
    channel?.messages.cache.get(recentMessage.reference.messageId);
  if (repliedMessage) {
    // discord.js's cache holds Discord's copy — blank if withheld.
    messageData.repliedMessage = withLentContent(repliedMessage);
    return;
  }
  pending.replies.push({
    messageId: recentMessage.id,
    referenceId: recentMessage.reference.messageId,
    promise: channel?.messages
      .fetch(recentMessage.reference.messageId)
      .catch((error: Error) => {
        console.log(
          `Could not fetch replied message ${recentMessage.reference?.messageId}:`,
          error.message,
        );
        return null;
      }),
  });
}

/** Start the captions of what a member's message shows beside its images. */
function startMemberCaptions(
  { askedFor, localMongo }: Extraction,
  pending: PendingLookups,
  { recentMessage, isLastMessage }: MessageProcessingData,
): void {
  // Start the sticker caption now; the envelope step joins it.
  prefetch(() => collectStickerPart(recentMessage, localMongo, askedFor));

  // Queue emoji extraction
  pending.emojis.push({
    messageId: recentMessage.id,
    // The emojis of the message he answers are shown to him as well.
    promise: extractEmojisFromAllMessage(recentMessage, localMongo, {
      ...askedFor,
      shown: isLastMessage,
    }),
  });
}

/** Queue audio transcription */
function queueTranscription(
  { askedFor, localMongo }: Extraction,
  pending: PendingLookups,
  recentMessage: Message,
  audioUrls: string[] | undefined,
): void {
  if (!audioUrls?.length) return;
  pending.audio.push({
    message: recentMessage,
    promise: AIService.transcribeAudioUrls(
      audioUrls,
      recentMessage.id,
      localMongo,
      askedFor,
    ),
  });
}

/** Collect user data */
function noteParticipant(
  content: ExtractedContent,
  { user, member, recentMessage }: MessageProcessingData,
): void {
  const userExists = content.participantsCollection.get(user.id);
  if (!userExists) {
    content.participantsCollection.set(user.id, { user, member });

    // Store avatar URLs — the agent calls describe_image on-demand
    // instead of pre-captioning every avatar on every message.
    const avatarUrl = avatarUrlOf(user, member);
    if (avatarUrl) {
      content.participantsAvatarsCollection.set(user.id, avatarUrl);
    }
  } else if (
    userExists.time !== undefined &&
    userExists.time < recentMessage.createdTimestamp
  ) {
    userExists.time = recentMessage.createdTimestamp;
  }
}

/** Store the author of a member's message, and those it mentions. */
function noteUsersAndMentions(
  content: ExtractedContent,
  { user, member, recentMessage }: MessageProcessingData,
): void {
  // Store participants
  content.participantsUsersCollection.set(user.id, user);
  if (member) {
    content.participantsMembersCollection.set(member.id, member);
  }

  // Store mentions
  const userMentions = recentMessage.mentions.users;
  const memberMentions = recentMessage.mentions.members;
  if (userMentions?.size) {
    content.userMentionsCollection = new Collection([
      ...content.userMentionsCollection,
      ...userMentions,
    ]);
  }
  if (memberMentions?.size) {
    content.memberMentionsCollection = new Collection([
      ...content.memberMentionsCollection,
      ...memberMentions,
    ]);
  }
}

/** First pass: start all lookups, and note who takes part. */
export async function startLookups(
  extraction: Extraction,
): Promise<PendingLookups> {
  const { recentXMessages, botId, content } = extraction;
  const pending: PendingLookups = {
    messages: [],
    emojis: [],
    audio: [],
    images: [],
    replies: [],
    linkProbes: [],
  };
  const messageSequenceInfo = sequencePositions(recentXMessages, botId);

  for (const [index, recentMessage] of recentXMessages.entries()) {
    const member = recentMessage.member;
    const user = recentMessage.author;

    if (!user || !user.id) {
      console.warn(
        `❌ [DiscordService:getParticipants] User is null or missing ID in message: ${recentMessage.id}`,
      );
      continue;
    }

    // Get the sequence info for this message
    const sequenceInfo = messageSequenceInfo.get(index) || {
      xOfY: 0,
      total: 0,
    };
    const messageData: MessageProcessingData = {
      index,
      recentMessage,
      member: member ?? null,
      user,
      isBot: user.id === botId,
      isLastMessage: index === recentXMessages.length - 1,
      userMessageXofY: sequenceInfo.xOfY,
      sequentialUserMessages: sequenceInfo.total,
    };

    if (messageData.isBot) {
      // Queue image captioning for the bot's own attachments (generated
      // images). Captions are hash-cached in Mongo, so each image is only
      // vision-captioned once. Without this, the bot's generated images
      // reach the model as bare filenames ("lupos.png") and replies to
      // them carry no indication that an image exists at all.
      queueImageCaptions(extraction, pending, recentMessage);
    } else {
      noteParticipant(content, messageData);
      startMemberCaptions(extraction, pending, messageData);
      const audioUrls =
        await DiscordUtilityService.extractAudioUrlsFromMessage(recentMessage);
      queueTranscription(extraction, pending, recentMessage, audioUrls);
      queueImageCaptions(extraction, pending, recentMessage);
      queueReply(extraction, pending, messageData);
      noteUsersAndMentions(content, messageData);
    }
    pending.messages.push(messageData);
  }
  return pending;
}

function storeTranscriptions(
  content: ExtractedContent,
  message: Message,
  transcriptionsMap: Map<string, TranscriptionMapObject>,
): void {
  content.messagesTranscriptionsCollection.set(
    message.id,
    new Collection(transcriptionsMap),
  );
  for (const [, transcriptionObject] of transcriptionsMap.entries()) {
    console.log(
      ...LogFormatter.transcribeSuccess({
        functionName,
        message,
        audioUrl: transcriptionObject.url,
        transcription: transcriptionObject.transcription,
        cached: transcriptionObject.cached,
      }),
    );
  }
}

function storePictures(
  content: ExtractedContent,
  message: Message,
  pictures: Awaited<ReturnType<typeof describePictures>>,
): void {
  content.messagesImagesCollection.set(
    message.id,
    new Collection(pictures.map((picture) => [picture.url, picture])),
  );
  for (const picture of pictures) {
    if (!("hash" in picture)) continue;
    console.log(
      ...LogFormatter.captionSuccess({
        functionName,
        hash: picture.hash,
        message,
        imageUrl: picture.url,
        caption: picture.caption,
        cached: picture.cached,
      }),
    );
  }
}

/**
 * Wait for all lookups and store what they found. Returns the replied-to
 * messages that had to be fetched, by the id of the message that replies.
 */
export async function settleLookups(
  content: ExtractedContent,
  pending: PendingLookups,
): Promise<Record<string, Message>> {
  const [emojis, audio, images, replies] = await Promise.all([
    Promise.allSettled(pending.emojis.map(({ promise }) => promise)),
    Promise.allSettled(pending.audio.map(({ promise }) => promise)),
    Promise.allSettled(pending.images.map(({ promise }) => promise)),
    Promise.allSettled(pending.replies.map(({ promise }) => promise)),
  ]);

  for (const result of emojis) {
    if (result.status === "fulfilled" && result.value?.size) {
      for (const [emoji, emojiObject] of result.value.entries()) {
        content.messagesEmojisCollection.set(emoji, emojiObject);
      }
    }
  }
  for (const [index, result] of audio.entries()) {
    if (result.status === "fulfilled") {
      const { message } = pending.audio[index];
      storeTranscriptions(content, message, result.value.transcriptionsMap);
    }
  }
  for (const [index, result] of images.entries()) {
    if (result.status === "fulfilled" && result.value.length) {
      storePictures(content, pending.images[index].message, result.value);
    }
  }
  const repliesMap: Record<string, Message> = {};
  for (const [index, result] of replies.entries()) {
    if (result.status === "fulfilled" && result.value) {
      const { messageId } = pending.replies[index];
      repliesMap[messageId] = withLentContent(result.value);
    }
  }
  return repliesMap;
}
