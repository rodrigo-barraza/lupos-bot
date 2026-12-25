// ============================================================
// ConversationExtractor — recent-message → conversation builder
// ============================================================
// Owns the transformation of a Discord channel's recent messages into
// the ChatMessage conversation array sent to the agent: it chooses the
// messages, then has their lookups done (ExtractionLookups) and their
// turns built (ConversationTurns).
// ============================================================

import type {
  Collection as DiscordCollection,
  Message,
  User,
} from "discord.js";

import AIService from "#root/services/AIService.ts";
import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import { addConversationTurns } from "#root/services/discord/ConversationTurns.ts";
import { startExtraction } from "#root/services/discord/Extraction.ts";
import type { ExtractedContent } from "#root/services/discord/Extraction.ts";
import {
  settleLookups,
  startLookups,
} from "#root/services/discord/ExtractionLookups.ts";
import {
  collectStickerPart,
  describePictures,
  extractEmojisFromAllMessage,
} from "#root/services/discord/MessagePictures.ts";
import type PrepTimings from "#root/services/discord/PrepTimings.ts";
import { prefetch } from "#root/utilities/PromiseMemo.ts";

export {
  extractEmojisFromAllMessage,
  splitEmojiNameAndId,
} from "#root/services/discord/MessagePictures.ts";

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
  const askedFor = { askedBy: message };
  prefetch(async () =>
    describePictures(
      await DiscordUtilityService.extractImageUrlsFromMessage(message),
      localMongo,
      askedFor,
    ),
  );
  prefetch(() => extractEmojisFromAllMessage(message, localMongo, askedFor));
  prefetch(() => collectStickerPart(message, localMongo, askedFor));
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

/** The messages strictly newer than the watermark, but for the skipped. */
function messagesAfter(
  recentMessages: DiscordCollection<string, Message>,
  watermark: string,
  skipMessageIds?: Set<string>,
): Message[] {
  const afterId = BigInt(watermark);
  return [...recentMessages.values()].filter((recentMessage: Message) => {
    if (skipMessageIds?.has(recentMessage.id)) return false;
    try {
      return BigInt(recentMessage.id) > afterId;
    } catch {
      return false;
    }
  });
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
): Promise<ExtractedContent> {
  // All messages are kept as conversation context — bot messages, other users'
  // messages, and the current message. The agent needs the full channel history
  // to understand the ongoing discussion.
  const { message, recentMessages } = queuedDatum;
  const totalMessages = recentMessages.size;

  let recentXMessages: Message[];
  if (options.afterId) {
    recentXMessages = messagesAfter(
      recentMessages,
      options.afterId,
      options.skipMessageIds,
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
        message.content,
        message,
        "",
      ));

    console.log(
      `PROCESSING ${messagesToFetch} MESSAGES (out of ${totalMessages} available)`,
    );

    recentXMessages = recentMessages.last(messagesToFetch);
  }
  options.onWindowSelected?.(recentXMessages);

  const extraction = startExtraction({
    message,
    recentMessages,
    recentXMessages,
    localMongo,
    extraInContextIds: options.extraInContextIds,
  });
  const { content } = extraction;
  const { timings } = options;
  const firstPassStartedAt = performance.now();

  if (message.guild) {
    const pending = await startLookups(extraction);
    void Promise.allSettled(pending.linkProbes).then(() =>
      timings?.record("links", performance.now() - firstPassStartedAt),
    );
    const repliesMap = await settleLookups(content, pending);
    timings?.record("media", performance.now() - firstPassStartedAt);

    const envelopesStartedAt = performance.now();
    await addConversationTurns(extraction, pending.messages, repliesMap);
    timings?.record("envelopes", performance.now() - envelopesStartedAt);
  }

  // Clean up collections
  const { memberMentionsCollection } = content;
  content.userMentionsCollection = content.userMentionsCollection.filter(
    (user: User) => !memberMentionsCollection.has(user.id),
  );
  memberMentionsCollection.delete(extraction.botId);
  return content;
}
