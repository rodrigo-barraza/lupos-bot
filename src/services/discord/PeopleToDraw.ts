// ============================================================
// PeopleToDraw — whose likeness a drawing needs, when nobody was tagged
// ============================================================
// People named in the request, a group ("everyone", "the top 5"), or the
// author. Deterministic matching only (ImageIntent), so an ordinary message
// costs no model call. Those found are added to the turn's mentions too,
// which lists them in the prompt.
// ============================================================

import type { Collection, Message } from "discord.js";

import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import {
  detectGroupReference,
  findUntaggedNameMatches,
  hasAdditiveSelfReference,
  hasSelfReferenceRegex,
  type KnownParticipant,
} from "#root/services/discord/ImageIntent.ts";
import { hasPicture } from "#root/services/discord/ReplyChainImages.ts";
import type { ConversationPeople } from "#root/services/discord/ReplyTurnInput.ts";

/** What a message says. */
export const wordsOf = (message: Message): string =>
  message.cleanContent || message.content || "";

/**
 * Resolve a userId into memberMentionsCollection or userMentionsCollection.
 * Checks cache first, then falls back to guild API fetch.
 * Deduplicates logic previously repeated in name-match and group-reference blocks.
 */
async function ensureMentionPopulated(
  userId: string,
  message: Message,
  {
    memberMentionsCollection,
    userMentionsCollection,
    participantsMembersCollection,
    participantsUsersCollection,
  }: ConversationPeople,
  logPrefix: string,
) {
  if (memberMentionsCollection.has(userId)) return;
  const member =
    participantsMembersCollection.get(userId) ||
    message.guild?.members?.cache?.get(userId);
  const user = participantsUsersCollection.get(userId);
  if (member) {
    memberMentionsCollection.set(userId, member);
  } else if (user) {
    userMentionsCollection.set(userId, user);
  } else if (message.guild) {
    try {
      const fetchedMember =
        await DiscordUtilityService.retrieveMemberFromGuildById(
          message.guild!,
          userId,
        );
      if (fetchedMember) {
        memberMentionsCollection.set(userId, fetchedMember);
      }
    } catch {
      console.warn(
        `${logPrefix} [DiscordService] Could not fetch member ${userId} from guild`,
      );
    }
  }
}

/** The people of the conversation not in `taken`, which they join. */
function participantsBut(
  taken: Set<string>,
  {
    participantsMembersCollection,
    participantsUsersCollection,
  }: ConversationPeople,
): KnownParticipant[] {
  const knownParticipants: KnownParticipant[] = [];
  for (const [id, member] of participantsMembersCollection.entries()) {
    if (taken.has(id)) continue;
    taken.add(id);
    knownParticipants.push({
      id,
      username: member.user?.username || "",
      displayName:
        member.displayName ||
        member.user?.globalName ||
        member.user?.username ||
        "",
    });
  }
  // Also check participantsUsersCollection for users not in members
  for (const [id, user] of participantsUsersCollection.entries()) {
    if (taken.has(id)) continue;
    taken.add(id);
    knownParticipants.push({
      id,
      username: user.username || "",
      displayName: user.globalName || user.username || "",
    });
  }
  return knownParticipants;
}

/**
 * The server's members (from reactions, voice, other channels, etc.) whose
 * name appears in the message, but for bots and those in `taken`, which
 * they join.
 */
function membersNamed(
  message: Message,
  taken: Set<string>,
): KnownParticipant[] {
  const knownParticipants: KnownParticipant[] = [];
  const messageTextLower = wordsOf(message).toLowerCase();
  for (const [id, member] of message.guild?.members?.cache?.entries() ?? []) {
    if (taken.has(id) || member.user?.bot) continue;
    const username = (member.user?.username || "").toLowerCase();
    const displayName = (
      member.displayName ||
      member.user?.globalName ||
      ""
    ).toLowerCase();
    // Only include if the name (3+ chars) appears in the message text
    const hasNameMatch =
      (username.length >= 3 && messageTextLower.includes(username)) ||
      (displayName.length >= 3 && messageTextLower.includes(displayName));
    if (!hasNameMatch) continue;
    taken.add(id);
    knownParticipants.push({
      id,
      username: member.user?.username || "",
      displayName:
        member.displayName ||
        member.user?.globalName ||
        member.user?.username ||
        "",
    });
  }
  return knownParticipants;
}

/** Adds whoever the message names, as whole words, without a tag. */
async function addNamedPeople(
  drawn: Set<string>,
  message: Message,
  botId: string,
  people: ConversationPeople,
) {
  // Build list of known participants (exclude bot, already-mentioned users, and message author)
  // The author is excluded because "draw your X" shouldn't match the author's name.
  // If the author wants to draw themselves, they should use "draw me" or @mention themselves.
  const taken = new Set([
    ...(people.memberMentionsCollection?.keys() || []),
    ...(people.userMentionsCollection?.keys() || []),
    botId,
    message.author?.id,
  ]);

  const knownParticipants = [
    ...participantsBut(taken, people),
    ...membersNamed(message, taken),
  ];

  if (knownParticipants.length > 0) {
    // Deterministic name matching — word-boundary check against the pre-filtered list.
    // knownParticipants already only contains names that appear in the message text,
    // so this is a refinement pass using word boundaries to avoid false positives.
    const matchedIds = findUntaggedNameMatches(
      wordsOf(message),
      knownParticipants,
    );

    for (const matchedId of matchedIds) {
      drawn.add(matchedId);
      // Add to memberMentionsCollection so they get full generateDescription treatment
      await ensureMentionPopulated(matchedId, message, people, "🏷️");
    }

    if (drawn.size > 0) {
      console.log(
        `🏷️ [DiscordService] Detected ${drawn.size} untagged user(s) in draw request: ${[...drawn].join(", ")}`,
      );
    }
  }
}

/** The `groupCount` most talkative people, with the author among them. */
function mostTalkative(
  groupCount: number,
  message: Message,
  recentMessages: Collection<string, Message>,
  botId: string,
): string[] {
  // Rank participants by message count in recentMessages (exclude bot only)
  const messageCounts = new Map();
  for (const message of recentMessages.values()) {
    const authorId = message.author?.id;
    if (!authorId || authorId === botId) continue;
    messageCounts.set(authorId, (messageCounts.get(authorId) || 0) + 1);
  }

  // Sort by message count (most active first), cap at groupCount
  const cap =
    groupCount === 99
      ? Math.min(messageCounts.size, 10) // "everyone" capped at 10
      : Math.min(groupCount, messageCounts.size);

  const topUserIds = [...messageCounts.entries()]
    .sort((a: [string, number], b: [string, number]) => b[1] - a[1])
    .slice(0, cap)
    .map(([id]: [string, number]) => id);

  // Add the message author too (they said "us" / "the boys" — likely including themselves)
  if (!topUserIds.includes(message.author.id)) {
    topUserIds.unshift(message.author.id);
    // Keep within cap
    if (topUserIds.length > cap && cap > 0) topUserIds.pop();
  }

  return topUserIds;
}

/** Adds the people a group reference in the message comes to. */
async function addGroup(
  drawn: Set<string>,
  message: Message,
  recentMessages: Collection<string, Message>,
  botId: string,
  people: ConversationPeople,
) {
  const groupCount = detectGroupReference(wordsOf(message));
  if (groupCount <= 0) return;
  console.log(
    `👥 [DiscordService] Detected group reference requesting ${groupCount} people`,
  );

  const topUserIds = mostTalkative(groupCount, message, recentMessages, botId);

  for (const userId of topUserIds) {
    drawn.add(userId);
    await ensureMentionPopulated(userId, message, people, "👥");
  }

  if (topUserIds.length > 0) {
    console.log(
      `👥 [DiscordService] Auto-populated ${topUserIds.length} participants for group reference: ${topUserIds.join(", ")}`,
    );
  }
}

/**
 * Adds the author when the drawing is of them: name matching leaves them out
 * and they don't mention themselves, so "draw me" would attach no picture.
 * Only plain wordings are caught; for others the agent passes the avatar URL
 * itself through generate_image's referenceImages.
 * In reply to a picture of the bot's, that picture is the subject ("make me a
 * bigger version"), so the author is added only when the words ask for them to
 * be put in it ("add me to this").
 */
function addAuthor(
  drawn: Set<string>,
  message: Message,
  repliedToBotImage: boolean,
) {
  if (drawn.has(message.author.id)) return;
  const selfText = wordsOf(message);

  const selfReferenceHit = repliedToBotImage
    ? hasAdditiveSelfReference(selfText)
    : hasSelfReferenceRegex(selfText);
  if (selfReferenceHit) {
    drawn.add(message.author.id);
    console.log(
      `🪞 [DiscordService] Self-referential detected (${repliedToBotImage ? "additive-edit" : "regex fast-path"}) — adding author ${message.author.id} to image references`,
    );
  }
}

/** Words that mean whoever wrote the message being replied to. */
const ITS_AUTHOR =
  /\b(?:(?:this|that) (?:guy|girl|person|dude|user|member|clown|idiot)|(?:i'?m|i am) replying to|who(?:ever)? (?:said|wrote|posted|sent)|(?:the|its) (?:author|op|poster))\b/i;

/** Words that mean the message being replied to, or whoever is in it. */
const WHAT_IT_SAYS = /\b(?:this|that|it|him|her|them|these|those)\b/i;

const SPEAKS_OF_THEMSELF = /\b(?:i|i'?m|me|my|myself|we|us|our)\b/i;

/** The people a message tags in its own words: a reply's tag isn't there. */
const taggedIn = ({ content, mentions }: Message): string[] =>
  [...(content ?? "").matchAll(/<@!?(\d+)>/g)]
    .map(([, id]) => id)
    .filter((id) => {
      const user = mentions?.users?.get(id);
      return user && !user.bot;
    });

/**
 * Adds whoever the message being replied to is by or about, when the drawing
 * is of them: its author is tagged or named by their part in it; or the
 * drawing is of what it says, with nobody else and no picture to be of
 * ("draw this"), which shows the people it tags, else its author.
 */
async function addRepliedTo(
  drawn: Set<string>,
  message: Message,
  repliedTo: Message | null,
  botId: string,
  people: ConversationPeople,
) {
  const author = repliedTo?.author;
  if (!repliedTo || !author) return;
  const isPerson = author.id !== botId && !author.bot;
  const words = wordsOf(message);
  const isAuthorMeant =
    new RegExp(`<@!?${author.id}>`).test(message.content ?? "") ||
    ITS_AUTHOR.test(words);
  if (isAuthorMeant) {
    if (isPerson) drawn.add(author.id);
    return;
  }
  const others = [...(message.mentions?.users?.keys() ?? [])].filter(
    (id) => id !== botId && id !== author.id,
  );
  const isOfItsWords =
    !drawn.size &&
    !others.length &&
    WHAT_IT_SAYS.test(words) &&
    !hasPicture(repliedTo);
  if (!isOfItsWords) return;
  const tagged = taggedIn(repliedTo);
  for (const userId of tagged) {
    drawn.add(userId);
    await ensureMentionPopulated(userId, message, people, "🖱️");
  }
  const isAuthorInIt =
    !tagged.length || SPEAKS_OF_THEMSELF.test(wordsOf(repliedTo));
  if (isPerson && isAuthorInIt) drawn.add(author.id);
}

/**
 * Everyone the drawing is to show: those found here and those tagged. A
 * reply tags whoever it answers by itself, which alone means nothing.
 */
export function castIdsOf(
  message: Message,
  peopleToDraw: ReadonlySet<string>,
  repliedTo: Message | null,
): string[] {
  const tagged = [...(message.mentions?.users?.values() ?? [])]
    .filter(({ id, bot }) => !bot && id !== repliedTo?.author?.id)
    .map(({ id }) => id);
  return [...new Set([...tagged, ...peopleToDraw])];
}

/**
 * The people an image request is about who were not tagged in it, by user
 * id. `repliedToBotImage`: it answers a picture Lupos posted.
 */
export async function findPeopleToDraw({
  message,
  recentMessages,
  botId,
  people,
  repliedTo,
  repliedToBotImage,
}: {
  message: Message;
  recentMessages: Collection<string, Message>;
  botId: string;
  people: ConversationPeople;
  repliedTo: Message | null;
  repliedToBotImage: boolean;
}): Promise<Set<string>> {
  const drawn = new Set<string>();
  await addNamedPeople(drawn, message, botId, people);
  await addGroup(drawn, message, recentMessages, botId, people);
  addAuthor(drawn, message, repliedToBotImage);
  await addRepliedTo(drawn, message, repliedTo, botId, people);
  return drawn;
}
