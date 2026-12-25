// ============================================================
// Extraction — what the steps of one conversation extraction share
// ============================================================
// The messages it reads, for whom, and the collections its steps fill.
// ============================================================

import { Collection } from "discord.js";
import type {
  Collection as DiscordCollection,
  GuildMember,
  Message,
  User,
} from "discord.js";
import type { MongoClient } from "mongodb";

import type { ChatMessage } from "#root/services/AIService.ts";
import { messagesSeen } from "#root/services/discord/MessagePictures.ts";
import type { MessagePicture } from "#root/services/discord/MessagePictures.ts";
import {
  chainIdsOf,
  REPLY_CHAIN_DEPTH,
} from "#root/services/discord/ReplyChainImages.ts";

/** What an extraction hands back, filled in step by step. */
export interface ExtractedContent {
  conversation: ChatMessage[];
  memberMentionsCollection: Collection<string, GuildMember>;
  messagesEmojisCollection: Collection<string, unknown>;
  messagesImagesCollection: Collection<
    string,
    DiscordCollection<string, MessagePicture>
  >;
  messagesTranscriptionsCollection: Collection<
    string,
    DiscordCollection<string, { transcription: string }>
  >;
  participantsAvatarsCollection: Collection<string, string | null>;
  participantsCollection: Collection<
    string,
    { user: User; member: GuildMember | null; time?: number }
  >;
  participantsMembersCollection: Collection<string, GuildMember>;
  participantsUsersCollection: Collection<string, User>;
  // Discord ids of every message this extraction turned into conversation
  // turns — the piggyback session records them so future slices never
  // re-process a message the frozen history already represents.
  representedMessageIds: string[];
  userMentionsCollection: Collection<string, User>;
}

export interface Extraction {
  /** The message Lupos answers. */
  message: Message;
  /** The fetched history, more than the conversation holds. */
  recentMessages: DiscordCollection<string, Message>;
  /** The messages that become the conversation, oldest first. */
  recentXMessages: Message[];
  botId: string;
  localMongo: MongoClient;
  // Whoever's turn runs by the time a slow caption is asked for, the work
  // of this one is booked under its asker.
  askedFor: { askedBy: Message };
  /** Ids of the messages whose pictures he sees for himself. */
  seen: Set<string>;
  // Real Discord snowflake ids of every message in the fetched window —
  // plus everything frozen in the piggyback session — used to emit
  // compact <replying-to in-context="true" /> references instead of
  // re-quoting messages the model already has in full.
  inContextMessageIds: Set<string>;
  content: ExtractedContent;
}

/** One message of the conversation, between the lookups and its turn. */
export interface MessageProcessingData {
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

function emptyContent(): ExtractedContent {
  return {
    conversation: [],
    memberMentionsCollection: new Collection(),
    messagesEmojisCollection: new Collection(),
    messagesImagesCollection: new Collection(),
    messagesTranscriptionsCollection: new Collection(),
    participantsAvatarsCollection: new Collection(),
    participantsCollection: new Collection(),
    participantsMembersCollection: new Collection(),
    participantsUsersCollection: new Collection(),
    representedMessageIds: [],
    userMentionsCollection: new Collection(),
  };
}

export function startExtraction({
  message,
  recentMessages,
  recentXMessages,
  localMongo,
  extraInContextIds,
}: Pick<
  Extraction,
  "message" | "recentMessages" | "recentXMessages" | "localMongo"
> & { extraInContextIds?: Set<string> }): Extraction {
  const botId = message.client.user!.id;
  return {
    message,
    recentMessages,
    recentXMessages,
    botId,
    localMongo,
    askedFor: { askedBy: message },
    seen: messagesSeen(
      recentXMessages,
      botId,
      // The one he answers and the links above it come with it (ReferenceImages).
      chainIdsOf(
        message,
        (id) => recentMessages.get(id),
        REPLY_CHAIN_DEPTH + 1,
      ),
    ),
    inContextMessageIds: new Set([
      ...recentXMessages.map((recentMessage: Message) => recentMessage.id),
      ...(extraInContextIds ?? []),
    ]),
    content: emptyContent(),
  };
}
