// ============================================================
// ConversationExtractor — recent-message → conversation builder
// ============================================================
// Extracted from DiscordService (R1 decomposition). Owns the
// transformation of a Discord channel's recent messages into the
// ChatMessage conversation array sent to the agent, plus the
// per-message content formatters (stickers, attachments, emojis).
// ============================================================

import { Collection } from "discord.js";
import type {
  Message,
  GuildMember,
  User,
  Collection as DiscordCollection,
} from "discord.js";

import AIService from "#root/services/AIService.ts";
import type {
  ChatMessage,
  CaptionMapObject,
  TranscriptionMapObject,
} from "#root/services/AIService.ts";
import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import utilities from "#root/utilities.ts";
import LogFormatter from "#root/formatters/LogFormatter.ts";
import {
  buildDiscordMessageEnvelope,
  buildMessageAnnotation,
  toIsoTime,
} from "#root/services/discord/MessageEnvelope.ts";
import type {
  AttachmentPart,
  EmbedPart,
  ReactionsPart,
  ReplyToPart,
  StickerPart,
} from "#root/services/discord/MessageEnvelope.ts";
import type PrepTimings from "#root/services/discord/PrepTimings.ts";
import { withLentContent } from "#root/services/discord/LentMessages.ts";
import { prefetch } from "#root/utilities/PromiseMemo.ts";
import { isMessageContentWithheld } from "#root/wrappers/DiscordWrapper.ts";

interface MessageProcessingData {
  index: number;
  recentMessage: Message;
  member: GuildMember | null;
  user: User;
  isBot: boolean;
  isLastMessage: boolean;
  userMessageXofY: number;
  sequentialUserMessages: number;
  repliedMessage?: Message;
}
// function to split emoji name and id, example: <:monkaHmm:722280797025075271>
export async function splitEmojiNameAndId(emoji: string) {
  const match = emoji.match(/<(a)?:(.+):(\d+)>/);
  if (match) {
    return {
      animated: !!match[1],
      name: match[2],
      id: match[3],
    };
  }
  return null;
}

export async function extractEmojisFromAllMessage(
  message: Message,
  localMongo: import("mongodb").MongoClient,
  type: string = "EMOJI",
) {
  // Returns a Collection of emojis with their captions
  const messageEmojisCollection = new Collection<string, unknown>();
  const messageEmojis =
    (message as Message).content
      .split(" ")
      .filter((part: string) => /<(a)?:.+:\d+>/g.test(part)) || [];

  if (messageEmojis.length > 0) {
    // Prepare all emoji URLs and create a mapping
    const emojiUrls: string[] = [];
    const emojiMapping = new Map(); // Map URL to original emoji string

    for (const emoji of messageEmojis) {
      const parsedEmoji = emoji.replace(/[\n#]/g, "");
      const parts = parsedEmoji.split(":");
      const lastPart = parts[parts.length - 1] || "";
      const emojiId = lastPart.slice(0, -1);
      const emojiUrl = `https://cdn.discordapp.com/emojis/${emojiId}.png`;

      emojiUrls.push(emojiUrl);
      emojiMapping.set(emojiUrl, emoji);
    }

    // Caption all images at once
    const { imagesMap } = await AIService.captionImages(
      emojiUrls,
      localMongo,
      type,
    );

    // Map the results back to the original emojis
    for (const [_hash, emojiData] of imagesMap) {
      const originalEmoji = emojiMapping.get(emojiData.url);
      if (originalEmoji) {
        messageEmojisCollection.set(originalEmoji, emojiData);
      }
    }
  }

  return messageEmojisCollection;
}

/**
 * Start the captions extractContentFromMessages will ask for when it
 * reaches this message — its image URLs (IMAGE), custom emojis (EMOJI)
 * and sticker (STICKER) — so its own calls join requests already running
 * (AIService's caption memo). For the trigger, which every extraction
 * includes: started at acceptance, alongside the history fetch.
 * Fire-and-forget; never throws.
 */
export function prefetchMessageCaptions(
  message: Message,
  localMongo: import("mongodb").MongoClient,
): void {
  prefetch(async () => {
    const imageUrls =
      await DiscordUtilityService.extractImageUrlsFromMessage(message);
    if (imageUrls.length) {
      await AIService.captionImages(imageUrls, localMongo, "IMAGE");
    }
  });
  prefetch(() => extractEmojisFromAllMessage(message, localMongo));
  prefetch(() => collectStickerPart(message, localMongo));
}

export interface ExtractContentOptions {
  /** Context window size; defaults to the keyword heuristic. */
  windowSize?: number;
  /**
   * Piggyback mode: only process messages strictly newer than this
   * snowflake (the session watermark), ignoring windowSize — the frozen
   * session already holds everything at or before it.
   */
  afterId?: string;
  /** Ids to exclude entirely (already represented in the frozen session). */
  skipMessageIds?: Set<string>;
  /**
   * Ids present verbatim in the frozen session — lets replies to frozen
   * messages render as compact in-context references instead of
   * re-quoting content the model already has.
   */
  extraInContextIds?: Set<string>;
  /**
   * Called with the messages this extraction will turn into the
   * conversation, as soon as they are chosen — lets the caller start
   * work that depends on the window while it is being read.
   */
  onWindowSelected?: (messages: Message[]) => void;
  /** Per-stage timings (links, media, envelopes) for the prep log. */
  timings?: PrepTimings;
}

export async function extractContentFromMessages(
  queuedDatum: {
    message: import("discord.js").Message;
    recentMessages: import("discord.js").Collection<
      string,
      import("discord.js").Message
    >;
    actionType?: string;
  },
  localMongo: import("mongodb").MongoClient,
  options: ExtractContentOptions = {},
) {
  const functionName = "extractContentFromMessages";

  const { message, recentMessages } = queuedDatum;

  // All messages are kept as conversation context — bot messages, other users'
  // messages, and the current message. The agent needs the full channel history
  // to understand the ongoing discussion.
  const filteredRecentMessages = recentMessages;

  const totalMessages = filteredRecentMessages.size;

  let recentXMessages: Message[];
  if (options.afterId) {
    const afterId = BigInt(options.afterId);
    recentXMessages = [...filteredRecentMessages.values()].filter(
      (recentMessage: Message) => {
        if (options.skipMessageIds?.has(recentMessage.id)) return false;
        try {
          return BigInt(recentMessage.id) > afterId;
        } catch {
          return false;
        }
      },
    );
    console.log(
      `PROCESSING ${recentXMessages.length} NEW MESSAGES after watermark ${options.afterId} (out of ${totalMessages} fetched)`,
    );
  } else {
    // Determine how many messages to process — deterministic keyword
    // heuristic (no longer needs timing data or hourly breakdowns)
    const messagesToFetch =
      options.windowSize ??
      (await AIService.generateTextDetermineHowManyMessagesToFetch(
        (message as Message).content,
        message,
        "",
      ));

    console.log(
      `PROCESSING ${messagesToFetch} MESSAGES (out of ${totalMessages} available)`,
    );

    recentXMessages = filteredRecentMessages.last(messagesToFetch);
  }
  options.onWindowSelected?.(recentXMessages);
  const client = message.client;

  // Initialize collections
  const participantsCollection = new Collection<
    string,
    { user: User; member: GuildMember | null; time?: number }
  >();
  const participantsAvatarsCollection = new Collection<string, string | null>();
  const participantsUsersCollection = new Collection<string, User>();
  const participantsMembersCollection = new Collection<string, GuildMember>();
  let memberMentionsCollection = new Collection<string, GuildMember>();
  let userMentionsCollection = new Collection<string, User>();
  const messagesImagesCollection = new Collection<
    string,
    DiscordCollection<string, { url: string; caption: string }>
  >();
  const messagesTranscriptionsCollection = new Collection<
    string,
    DiscordCollection<string, { transcription: string }>
  >();
  const messagesEmojisCollection = new Collection<string, unknown>();
  const conversation: ChatMessage[] = [];
  // Discord ids of every message this extraction turned into conversation
  // turns — the piggyback session records them so future slices never
  // re-process a message the frozen history already represents.
  const representedMessageIds: string[] = [];

  // Prepare all async operations
  const allPromises = {
    emojis: [] as {
      messageId: string;
      promise: Promise<Collection<string, unknown>>;
    }[],
    audio: [] as {
      message: Message;
      promise: Promise<{
        transcriptionsMap: Map<string, TranscriptionMapObject>;
      }>;
    }[],
    // Resolves null for a message with no image URLs (nothing captioned).
    images: [] as {
      message: Message;
      promise: Promise<{
        images: string[];
        imagesMap: Map<string, CaptionMapObject>;
      } | null>;
    }[],
    replies: [] as {
      messageId: string;
      referenceId: string;
      promise: Promise<Message | void | null>;
    }[],
  };

  // First pass: collect all async operations
  const messageProcessingData: MessageProcessingData[] = [];
  // Link probes (is this URL an image? which GIF is this Tenor page?)
  // are network round trips; they run concurrently and each message's
  // captions start as soon as its own links are resolved.
  const linkProbes: Promise<string[]>[] = [];
  const firstPassStartedAt = performance.now();
  /** Queue IMAGE captions for a message once its image URLs are known. */
  const queueImageCaptions = (recentMessage: Message) => {
    const imageUrlsPromise =
      DiscordUtilityService.extractImageUrlsFromMessage(recentMessage);
    linkProbes.push(imageUrlsPromise);
    allPromises.images.push({
      message: recentMessage,
      promise: imageUrlsPromise.then((imageUrls: string[]) =>
        imageUrls.length
          ? AIService.captionImages(imageUrls, localMongo, "IMAGE")
          : null,
      ),
    });
  };

  if ((message as Message).guild) {
    let index = 0;

    // Real Discord snowflake ids of every message in the fetched window —
    // plus everything frozen in the piggyback session — used to emit
    // compact <replying-to in-context="true" /> references instead of
    // re-quoting messages the model already has in full.
    const inContextMessageIds = new Set([
      ...recentXMessages.map((recentMessage: Message) => recentMessage.id),
      ...(options.extraInContextIds ?? []),
    ]);

    // Pre-calculate message sequences
    const messageSequenceInfo = new Map();
    let currentSequenceAuthor = null;
    let _currentSequenceStart = -1;
    let currentSequenceMessages: number[] = [];

    for (let i = 0; i < recentXMessages.length; i++) {
      const message = recentXMessages[i];
      const isBot = message.author.id === client.user!.id;

      if (isBot) {
        // If we had a sequence going, finalize it
        if (currentSequenceMessages.length > 0) {
          const total = currentSequenceMessages.length;
          for (const [
            position,
            msgIndex,
          ] of currentSequenceMessages.entries()) {
            messageSequenceInfo.set(msgIndex, {
              xOfY: position + 1,
              total: total,
            });
          }
        }
        // Reset for bot message
        currentSequenceAuthor = null;
        _currentSequenceStart = -1;
        currentSequenceMessages = [];
        // Bot messages don't get sequence info
        messageSequenceInfo.set(i, { xOfY: 0, total: 0 });
      } else {
        // User message
        if (message.author.id !== currentSequenceAuthor) {
          // New author - finalize previous sequence if exists
          if (currentSequenceMessages.length > 0) {
            const total = currentSequenceMessages.length;
            for (const [
              position,
              msgIndex,
            ] of currentSequenceMessages.entries()) {
              messageSequenceInfo.set(msgIndex, {
                xOfY: position + 1,
                total: total,
              });
            }
          }
          // Start new sequence
          currentSequenceAuthor = message.author.id;
          _currentSequenceStart = i;
          currentSequenceMessages = [i];
        } else {
          // Same author - continue sequence
          currentSequenceMessages.push(i);
        }
      }
    }

    // Finalize the last sequence if it exists
    if (currentSequenceMessages.length > 0) {
      const total = currentSequenceMessages.length;
      for (const [position, msgIndex] of currentSequenceMessages.entries()) {
        messageSequenceInfo.set(msgIndex, {
          xOfY: position + 1,
          total: total,
        });
      }
    }

    // Now process messages with the correct counts
    for (const recentMessage of recentXMessages) {
      const member = recentMessage.member;
      const user = (recentMessage as Message).author;

      if (!user || !user.id) {
        console.warn(
          `❌ [DiscordService:getParticipants] User is null or missing ID in message: ${recentMessage.id}`,
        );
        index++;
        continue;
      }

      const isBot = user.id === client.user!.id;
      const isLastMessage = index === recentXMessages.length - 1;

      // Get the sequence info for this message
      const sequenceInfo = messageSequenceInfo.get(index) || {
        xOfY: 0,
        total: 0,
      };
      const userMessageXofY = sequenceInfo.xOfY;
      const sequentialUserMessages = sequenceInfo.total;

      const messageData: MessageProcessingData = {
        index,
        recentMessage,
        member: member ?? null,
        user,
        isBot,
        isLastMessage,
        userMessageXofY,
        sequentialUserMessages,
      };

      if (isBot) {
        // Queue image captioning for the bot's own attachments (generated
        // images). Captions are hash-cached in Mongo, so each image is only
        // vision-captioned once. Without this, the bot's generated images
        // reach the model as bare filenames ("lupos.png") and replies to
        // them carry no indication that an image exists at all.
        queueImageCaptions(recentMessage);

        messageProcessingData.push(messageData);
      } else {
        // Collect user data
        const userExists = participantsCollection.get(user.id);
        if (!userExists) {
          participantsCollection.set(user.id, { user, member });

          // Store avatar URLs — the agent calls describe_image on-demand
          // instead of pre-captioning every avatar on every message.
          let avatarUrl: string | null = null;
          if (user) {
            avatarUrl = user.avatar
              ? utilities.getDiscordAvatarUrl(user.id, user.avatar)
              : null;
          }
          if (member?.avatar) {
            avatarUrl = utilities.getDiscordAvatarUrl(member.id, member.avatar);
          }

          if (avatarUrl) {
            participantsAvatarsCollection.set(user.id, avatarUrl);
          }
        } else if (
          userExists.time !== undefined &&
          userExists.time < recentMessage.createdTimestamp
        ) {
          userExists.time = recentMessage.createdTimestamp;
        }

        // Start the sticker caption now; the envelope step below joins it.
        prefetch(() => collectStickerPart(recentMessage, localMongo));

        // Queue emoji extraction
        allPromises.emojis.push({
          messageId: recentMessage.id,
          promise: extractEmojisFromAllMessage(recentMessage, localMongo),
        });

        // Queue audio transcription
        const audioUrls =
          await DiscordUtilityService.extractAudioUrlsFromMessage(
            recentMessage,
          );
        if (audioUrls?.length) {
          allPromises.audio.push({
            message: recentMessage,
            promise: AIService.transcribeAudioUrls(
              audioUrls,
              recentMessage.id,
              localMongo,
            ),
          });
        }

        // Queue image captioning
        queueImageCaptions(recentMessage);

        // Queue reply fetching — a message replied to from inside the
        // fetched history is already in hand (and the history fetch itself
        // evicts the newest messages from discord.js's 200-per-channel
        // cache, so the cache would miss and cost a REST call each).
        if (recentMessage.reference?.messageId) {
          const channel = recentMessage.channel || (message as Message).channel;
          const repliedMessage =
            recentMessages.get(recentMessage.reference.messageId) ??
            channel?.messages.cache.get(recentMessage.reference.messageId);
          if (!repliedMessage) {
            allPromises.replies.push({
              messageId: recentMessage.id,
              referenceId: recentMessage.reference!.messageId,
              promise: channel?.messages
                .fetch(recentMessage.reference!.messageId as string)
                .catch((error: Error) => {
                  console.log(
                    `Could not fetch replied message ${recentMessage.reference?.messageId}:`,
                    error.message,
                  );
                  return null;
                }),
            });
          } else {
            // discord.js's cache holds Discord's copy — blank if withheld.
            messageData.repliedMessage = withLentContent(repliedMessage);
          }
        }

        // Store participants
        participantsUsersCollection.set(user.id, user);
        if (member) {
          participantsMembersCollection.set(member.id, member);
        }

        // Store mentions
        const userMentions = recentMessage.mentions.users;
        const memberMentions = recentMessage.mentions.members;
        if (userMentions?.size) {
          userMentionsCollection = new Collection([
            ...userMentionsCollection,
            ...userMentions,
          ]);
        }
        if (memberMentions?.size) {
          memberMentionsCollection = new Collection([
            ...memberMentionsCollection,
            ...memberMentions,
          ]);
        }

        messageProcessingData.push(messageData);
      }

      index++;
    }

    void Promise.allSettled(linkProbes).then(() =>
      options.timings?.record("links", performance.now() - firstPassStartedAt),
    );
    // Execute all promises in parallel
    const results = await Promise.allSettled([
      ...allPromises.emojis.map(
        (item: {
          messageId: string;
          promise: Promise<Collection<string, unknown>>;
        }) => item.promise,
      ),
      ...allPromises.audio.map(
        (item: {
          message: Message;
          promise: Promise<{
            transcriptionsMap: Map<string, TranscriptionMapObject>;
          }>;
        }) => item.promise,
      ),
      ...allPromises.images.map(
        (item: {
          message: Message;
          promise: Promise<{
            images: string[];
            imagesMap: Map<string, CaptionMapObject>;
          } | null>;
        }) => item.promise,
      ),
      ...allPromises.replies.map(
        (item: {
          messageId: string;
          referenceId: string;
          promise: Promise<Message | void | null>;
        }) => item.promise,
      ),
    ]);

    // Process results
    let resultIndex = 0;

    // Process emojis
    for (const _item of allPromises.emojis) {
      const result = results[resultIndex++] as PromiseSettledResult<
        Collection<string, unknown>
      >;
      if (result.status === "fulfilled" && result.value?.size) {
        for (const [emoji, emojiObject] of result.value.entries()) {
          messagesEmojisCollection.set(emoji, emojiObject);
        }
      }
    }

    // Process audio
    for (const item of allPromises.audio) {
      const result = results[resultIndex++] as PromiseSettledResult<{
        transcriptionsMap: Map<string, TranscriptionMapObject>;
      }>;
      if (result.status === "fulfilled") {
        const { transcriptionsMap } = result.value;
        messagesTranscriptionsCollection.set(
          item.message.id,
          new Collection(transcriptionsMap),
        );
        for (const [, transcriptionObject] of transcriptionsMap.entries()) {
          console.log(
            ...LogFormatter.transcribeSuccess({
              functionName,
              message: item.message,
              audioUrl: transcriptionObject.url,
              transcription: transcriptionObject.transcription,
              cached: transcriptionObject.cached,
            }),
          );
        }
      }
    }

    // Process images
    for (const item of allPromises.images) {
      const result = results[resultIndex++] as PromiseSettledResult<{
        images: string[];
        imagesMap: Map<string, CaptionMapObject>;
      } | null>;
      if (result.status === "fulfilled" && result.value) {
        const { imagesMap } = result.value;
        messagesImagesCollection.set(
          item.message.id,
          new Collection(imagesMap),
        );
        for (const [hash, mapObject] of imagesMap.entries()) {
          console.log(
            ...LogFormatter.captionSuccess({
              functionName,
              hash,
              message: item.message,
              imageUrl: mapObject.url,
              caption: mapObject.caption,
              cached: mapObject.cached,
            }),
          );
        }
      }
    }

    // Process replies
    const repliesMap: Record<string, Message> = {};
    for (const item of allPromises.replies) {
      const result = results[resultIndex++];
      if (result.status === "fulfilled" && result.value) {
        repliesMap[item.messageId] = withLentContent(result.value as Message);
      }
    }
    options.timings?.record("media", performance.now() - firstPassStartedAt);

    // Body parts of every user message (and of each replied-to message
    // that is not already in context) — collected concurrently: a
    // sticker is a caption lookup (download + Mongo), and one per
    // message in turn used to add up.
    const envelopesStartedAt = performance.now();
    const collectBodyParts = (bodyMessage: Message) =>
      collectMessageBodyParts(
        bodyMessage,
        messagesTranscriptionsCollection,
        messagesImagesCollection,
        localMongo,
      );
    // The reply chain of the message Lupos answers: a reply to a reply to
    // a reply is one exchange, and the question ("@Lupos which time did
    // they agree on?") is usually about its earlier links. Walk the
    // in-window part of the chain from the trigger; from the first message
    // whose parent lies outside the window, quote up to REPLY_CHAIN_DEPTH
    // earlier links nested inside its <replying-to>.
    const triggerMessage = message as Message;
    const chainIds = new Set([triggerMessage.id]);
    for (
      let link: Message | undefined = triggerMessage;
      link?.reference?.messageId &&
      inContextMessageIds.has(link.reference.messageId) &&
      !chainIds.has(link.reference.messageId);
    ) {
      link = recentMessages.get(link.reference.messageId);
      if (link) chainIds.add(link.id);
    }
    const earlierLinks = async (
      from: Message,
      depth: number,
    ): Promise<ReplyToPart | undefined> => {
      const id = from.reference?.messageId;
      if (!id || depth <= 0) return undefined;
      const known = recentMessages.get(id);
      if (inContextMessageIds.has(id)) {
        return {
          id,
          author: known ? displayNameOf(known) : undefined,
          authorId: known?.author?.id,
          inContext: true,
          contentWithheld: known ? isMessageContentWithheld(known) : undefined,
        };
      }
      const channel = from.channel ?? triggerMessage.channel;
      const found: Message | null | undefined =
        known ??
        channel?.messages.cache.get(id) ??
        (await channel?.messages.fetch(id).catch((error: Error) => {
          console.log(`Could not fetch earlier reply ${id}:`, error.message);
          return null;
        }));
      if (!found) return { id, deleted: true };
      const parent = withLentContent(found);
      const [parts, earlier] = await Promise.all([
        collectBodyParts(parent),
        earlierLinks(parent, depth - 1),
      ]);
      return { ...quotedReplyOf(parent, parts), replyTo: earlier };
    };
    const collectedBodyParts = await Promise.all(
      messageProcessingData.map(async (messageData) => {
        if (messageData.isBot) return null;
        const { recentMessage } = messageData;
        const repliedMessage: Message | undefined =
          messageData.repliedMessage ||
          (repliesMap[recentMessage.id] as Message | undefined);
        const quotesReply =
          !!recentMessage.reference?.messageId &&
          !!repliedMessage &&
          !inContextMessageIds.has(repliedMessage.id);
        const [bodyParts, repliedParts, earlierReplies] = await Promise.all([
          collectBodyParts(recentMessage),
          quotesReply ? collectBodyParts(repliedMessage!) : undefined,
          quotesReply && chainIds.has(recentMessage.id)
            ? earlierLinks(repliedMessage!, REPLY_CHAIN_DEPTH)
            : undefined,
        ]);
        return { repliedMessage, bodyParts, repliedParts, earlierReplies };
      }),
    );

    // Build conversation with all collected data
    for (const [messageIndex, messageData] of messageProcessingData.entries()) {
      const {
        recentMessage,
        user,
        isBot,
        userMessageXofY,
        sequentialUserMessages,
      } = messageData;

      representedMessageIds.push(recentMessage.id);

      if (isBot) {
        // Assistant turns carry exactly what the bot said. Platform-side
        // context (embeds, reactions, vision captions of the bot's own
        // attachments) goes into a separate <message-annotation> turn so
        // the model never sees structure it didn't author in its own turns.
        // Media-only bot posts get NO assistant turn — a contentless
        // assistant message adds nothing (the annotation below carries the
        // attachment context), and prism's harness strips empty assistant
        // turns on some iterations but not others, which mutates history
        // bytes mid-session and busts the provider prompt cache.
        if (recentMessage.content?.trim()) {
          conversation.push({
            role: "assistant",
            name: DiscordUtilityService.getUsernameNoSpaces(recentMessage),
            content: recentMessage.content,
          });
        }

        // Attachment metadata from the bot's own uploads
        const imageAttached = recentMessage.attachments?.find(
          (attachment: import("discord.js").Attachment) =>
            attachment.contentType?.includes("image"),
        );
        const dimensions =
          imageAttached?.width && imageAttached?.height
            ? `${imageAttached.width}x${imageAttached.height}`
            : undefined;
        const sizeMb = imageAttached?.size
          ? (imageAttached.size / 1024 / 1024).toFixed(2)
          : undefined;

        // Vision captions for the bot's own attachments (populated by the
        // captioning queued in the first pass, keyed by message id).
        const botImagesCollection = messagesImagesCollection.get(
          recentMessage.id,
        );
        const botImages: { caption: string; url?: string }[] =
          botImagesCollection?.size
            ? [...botImagesCollection.values()].map((imageObject) => ({
                caption: imageObject.caption,
                ...(imageObject.url?.startsWith("http")
                  ? { url: imageObject.url }
                  : {}),
              }))
            : [];

        // Uploader-provided description — for the bot's own generated
        // images this is the generate_image prompt set at upload time.
        const imageDescription = imageAttached
          ? imageAttached.description ||
            imageAttached.title ||
            imageAttached.name.replace(/[_-]/g, " ")
          : undefined;

        const annotationAttachments: AttachmentPart[] = [];
        if (botImages.length) {
          botImages.forEach((botImage, captionIndex: number) => {
            annotationAttachments.push({
              kind: "image",
              caption: botImage.caption,
              ...(botImage.url ? { url: botImage.url } : {}),
              ...(captionIndex === 0
                ? { description: imageDescription, dimensions, sizeMb }
                : {}),
            });
          });
        } else if (imageAttached) {
          annotationAttachments.push({
            kind: "image",
            caption: imageDescription,
            dimensions,
            sizeMb,
            ...(imageAttached.url ? { url: imageAttached.url } : {}),
          });
        }

        // The bot's own video/audio/file uploads (trim_video clips, audio
        // remixes) — URL handles so follow-up edits can chain on them.
        for (const attachment of recentMessage.attachments?.values() ?? []) {
          if (attachment.contentType?.startsWith("image/")) continue;
          const mediaKind = attachment.contentType?.startsWith("video/")
            ? "video"
            : attachment.contentType?.startsWith("audio/")
              ? "audio"
              : "file";
          const mediaUrl = attachment.proxyURL || attachment.url;
          annotationAttachments.push({
            kind: mediaKind,
            description: attachment.name || undefined,
            ...(attachment.size
              ? { sizeMb: (attachment.size / 1024 / 1024).toFixed(2) }
              : {}),
            ...(mediaUrl?.startsWith("http") ? { url: mediaUrl } : {}),
          });
        }

        const annotationEmbeds = embedPartsOf(recentMessage);

        const annotation = buildMessageAnnotation({
          forId: recentMessage.id,
          attachments: annotationAttachments,
          embeds: annotationEmbeds,
          reactions: reactionsPartOf(recentMessage),
        });
        if (annotation) {
          // Platform-generated context, not user input — system role, same
          // as Prism's own mid-conversation injections. Providers without
          // mid-turn system support demote it on the wire (the
          // <message-annotation> tag remains the signal), and it stays
          // out of user-facing paths like memory extraction.
          conversation.push({
            role: "system",
            content: annotation,
          });
        }
      } else {
        // ── User message → <discord-message> envelope ─────────────
        const { repliedMessage, bodyParts, repliedParts, earlierReplies } =
          collectedBodyParts[messageIndex]!;

        let replyTo: ReplyToPart | undefined;
        if (recentMessage.reference?.messageId) {
          if (!repliedMessage) {
            replyTo = {
              id: recentMessage.reference.messageId,
              deleted: true,
            };
          } else if (inContextMessageIds.has(repliedMessage.id)) {
            // The quoted message is already in this window verbatim —
            // reference it by id instead of duplicating its content.
            replyTo = {
              id: repliedMessage.id,
              author: displayNameOf(repliedMessage),
              authorId: repliedMessage.author?.id,
              inContext: true,
              contentWithheld: isMessageContentWithheld(repliedMessage),
            };
          } else {
            // Reply image URLs are context, not part of the current
            // message — captions are included, images not re-attached.
            replyTo = {
              ...quotedReplyOf(repliedMessage, repliedParts),
              replyTo: earlierReplies,
            };
          }
        }

        // Every message carries its reactions: they show how the room took
        // it (which joke landed, who was piled on). A bribe still counts
        // only on the message he answers — the persona's bribe rule says so.
        const envelopeContent = buildDiscordMessageEnvelope({
          id: recentMessage.id,
          author: displayNameOf(recentMessage) || user.username,
          authorUsername: user.username,
          authorId: user.id,
          time: toIsoTime(recentMessage.createdTimestamp),
          sequence: { index: userMessageXofY, total: sequentialUserMessages },
          edited: !!recentMessage.editedTimestamp,
          contentWithheld: isMessageContentWithheld(recentMessage),
          replyTo,
          content: recentMessage.content || undefined,
          transcription: bodyParts.transcription,
          attachments: bodyParts.attachments,
          sticker: bodyParts.sticker,
          reactions: reactionsPartOf(recentMessage),
        });

        const msgEntry: ChatMessage = {
          role: "user",
          name: DiscordUtilityService.getUsernameNoSpaces(recentMessage),
          content: envelopeContent,
        };
        // Attach image URLs to this specific message for multimodal vision
        if (bodyParts.messageImageUrls.length > 0) {
          msgEntry.images = bodyParts.messageImageUrls;
        }
        conversation.push(msgEntry);
      }
    }
    options.timings?.record(
      "envelopes",
      performance.now() - envelopesStartedAt,
    );
  }

  // Clean up collections
  userMentionsCollection = userMentionsCollection.filter(
    (user: User) => !memberMentionsCollection.has(user.id),
  );
  memberMentionsCollection.delete(client.user!.id);

  return {
    conversation,
    memberMentionsCollection,
    messagesEmojisCollection,
    messagesImagesCollection,
    messagesTranscriptionsCollection,
    participantsAvatarsCollection,
    participantsCollection,
    participantsMembersCollection,
    participantsUsersCollection,
    representedMessageIds,
    userMentionsCollection,
  };
}

/** Display name of a message's author: server nickname > global name > username. */
/** How many links before the quoted parent a reply chain is followed. */
export const REPLY_CHAIN_DEPTH = 4;

/** A message's embeds as envelope parts (title, text, fields, footer). */
export function embedPartsOf(message: Message): EmbedPart[] {
  return (message.embeds ?? []).map((embed: import("discord.js").Embed) => ({
    title: embed.title || undefined,
    description: embed.description || undefined,
    url: embed.url || undefined,
    fields: embed.fields?.length
      ? embed.fields.map(
          (field: { name: string; value: string }) =>
            `${field.name}: ${field.value}`,
        )
      : undefined,
    footer: embed.footer?.text || undefined,
  }));
}

/** A replied-to message quoted in full (its images as captions only). */
export function quotedReplyOf(
  message: Message,
  parts:
    | Pick<
        Awaited<ReturnType<typeof collectMessageBodyParts>>,
        "transcription" | "attachments" | "sticker"
      >
    | undefined,
): ReplyToPart {
  return {
    id: message.id,
    author: displayNameOf(message),
    authorId: message.author?.id,
    time: toIsoTime(message.createdTimestamp),
    contentWithheld: isMessageContentWithheld(message),
    content: message.content || undefined,
    transcription: parts?.transcription,
    attachments: parts?.attachments,
    sticker: parts?.sticker,
    reactions: reactionsPartOf(message),
  };
}

export function displayNameOf(message: Message): string | undefined {
  return (
    message.member?.displayName ||
    message.author?.globalName ||
    message.author?.username ||
    undefined
  );
}

/** Reactions on a message as a ReactionsPart, or undefined when there are none. */
export function reactionsPartOf(message: Message): ReactionsPart | undefined {
  if (!message.reactions?.cache?.size) return undefined;
  return {
    count: message.reactions.cache.size,
    list: utilities.formatReactions(message.reactions.cache, "inline"),
  };
}

/** Sticker on a message as a StickerPart (vision-captioned), or undefined. */
export async function collectStickerPart(
  message: Message,
  localMongo: import("mongodb").MongoClient,
): Promise<StickerPart | undefined> {
  if (message.stickers.size !== 1) return undefined;
  const sticker = message.stickers.first();
  if (!sticker) return undefined;
  const { images } = await AIService.captionImages(
    [sticker.url],
    localMongo,
    "STICKER",
  );
  return {
    name: sticker.name,
    description: sticker.description || undefined,
    caption: images[0] || undefined,
    // Handle for image tools — Discord sticker CDN URLs are plain http(s)
    ...(sticker.url?.startsWith("http") ? { url: sticker.url } : {}),
  };
}

/**
 * Collect the structured body parts of a message — voice transcription,
 * captioned image attachments, and sticker — from the pre-computed
 * per-message collections. Also returns the raw image URLs so the
 * caller can attach them to the ChatMessage for multimodal vision.
 */
export async function collectMessageBodyParts(
  message: Message,
  messagesTranscriptionsCollection: DiscordCollection<
    string,
    DiscordCollection<string, { transcription: string }>
  >,
  messagesImagesCollection: DiscordCollection<
    string,
    DiscordCollection<string, { url: string; caption: string }>
  >,
  localMongo: import("mongodb").MongoClient,
): Promise<{
  transcription?: string;
  attachments: AttachmentPart[];
  sticker?: StickerPart;
  messageImageUrls: string[];
}> {
  const transcriptionsCollection = messagesTranscriptionsCollection.get(
    message.id,
  );
  const imagesCollection = messagesImagesCollection.get(message.id);

  const transcription = transcriptionsCollection?.size
    ? transcriptionsCollection.values().next().value?.transcription || undefined
    : undefined;

  const attachments: AttachmentPart[] = [];
  const messageImageUrls: string[] = [];
  if (imagesCollection?.size) {
    for (const [, image] of imagesCollection.entries()) {
      attachments.push({
        kind: "image",
        caption: image.caption,
        // http(s) only — data: URIs are pixels-only context, no text handle
        ...(image.url?.startsWith("http") ? { url: image.url } : {}),
      });
      messageImageUrls.push(image.url);
    }
  }

  // Video/audio/file attachments get envelope parts with URL handles so
  // the model can reach them with tools (trim_video, remix_audio, read_url
  // for text files, …) — without this, non-image media is invisible in the
  // transcript. Images are covered by the captioned collection above;
  // voice messages keep their <transcription> for content, the audio part
  // adds the handle.
  for (const attachment of message.attachments?.values() ?? []) {
    if (attachment.contentType?.startsWith("image/")) continue;
    const mediaKind = attachment.contentType?.startsWith("video/")
      ? "video"
      : attachment.contentType?.startsWith("audio/")
        ? "audio"
        : "file";
    const mediaUrl = attachment.proxyURL || attachment.url;
    attachments.push({
      kind: mediaKind,
      description: attachment.name || undefined,
      ...(attachment.size
        ? { sizeMb: (attachment.size / 1024 / 1024).toFixed(2) }
        : {}),
      ...(mediaUrl?.startsWith("http") ? { url: mediaUrl } : {}),
    });
  }

  const sticker = await collectStickerPart(message, localMongo);
  return { transcription, attachments, sticker, messageImageUrls };
}
