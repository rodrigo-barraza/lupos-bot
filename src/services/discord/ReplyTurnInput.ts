// ============================================================
// ReplyTurnInput — what answering a message takes
// ============================================================

import type { Collection, GuildMember, Message, User } from "discord.js";
import type { MongoClient } from "mongodb";

import type { ReplyMode } from "#root/services/discord/Addressee.ts";
import type { AgentStatusTracker } from "#root/services/discord/AgentStatusTracker.ts";
import type PrepTimings from "#root/services/discord/PrepTimings.ts";
import type { SteerableTurn } from "#root/services/discord/TurnSteering.ts";

/** Everyone in or named by the conversation, by user id. */
export interface ConversationPeople {
  memberMentionsCollection: Collection<string, GuildMember>;
  userMentionsCollection: Collection<string, User>;
  participantsCollection: Collection<
    string,
    GuildMember | User | { id: string }
  >;
  participantsMembersCollection: Collection<string, GuildMember>;
  participantsUsersCollection: Collection<string, User>;
  participantsAvatarsCollection: Collection<string, string>;
}

/** Piggyback-session context for prompt-prefix caching. */
export interface TurnSession {
  channelId: string;
  /** True when the conversation rides a frozen session prefix. */
  piggyback: boolean;
  /** Discord ids represented by this request's extracted slice. */
  representedMessageIds: string[];
  /** Participant ids accumulated across the whole session. */
  cumulativeParticipantUserIds: string[];
}

/** What of a turn its answer still needs once the prompt is built. */
export interface TurnHandles {
  /** Live presence-status sink for /agent SSE events (optional). */
  statusTracker?: AgentStatusTracker;
  /** Piggyback-session context for prompt-prefix caching (optional). */
  session?: TurnSession;
  /**
   * How the trigger reached Lupos. "ambient" ⇒ nobody addressed him: the
   * directive says so and a [[pass]] reply means stay silent.
   */
  replyMode?: ReplyMode;
  /**
   * The running-turn handle follow-ups fold into (TurnSteering): it reads
   * the conversation id and `turn_input` acknowledgements off the stream
   * and closes when the stream ends.
   */
  steering?: SteerableTurn | null;
}

export interface ReplyTurnInput extends ConversationPeople, TurnHandles {
  conversation: Record<string, unknown>[];
  messagesEmojisCollection: Collection<string, unknown>;
  messagesImagesCollection: Collection<string, unknown>;
  queuedDatum: {
    message: Message;
    recentMessages: Collection<string, Message>;
    actionType?: string;
  };
  localMongo: MongoClient;
  /** Prep-stage timings; the [prep] line is logged right before /agent. */
  timings?: PrepTimings;
}
