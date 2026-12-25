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
 * Adds the author when the drawing is of them.
 *
 * The author is excluded from knownParticipants name matching, and
 * isn't in message.mentions when they only @mention the bot — so self-referential
 * requests would produce zero attached reference images without this block.
 *
 * Regex fast-path only (zero latency, no API cost). Cases the regex
 * can't cover — other languages, indirect refs, slang — are the
 * agent's call now: it passes the author's avatar URL explicitly via
 * generate_image's referenceImages parameter (the URL is in its
 * participant context / get_discord_user_profile).
 * When the message replies to a bot message that carries an image, the
 * replied-to image is the subject — skip self-reference detection so
 * "make me a bigger version" edits the generated image instead of
 * attaching the author's avatar. EXCEPTION: additive phrasings ("add
 * me to this", "put me in") want the author's likeness ADDED to that
 * image, so their avatar rides along as an extra reference — safe now
 * that references reach the image model labeled. @mention and
 * name-match attachment above are deliberately left untouched ("draw
 * me next to @Rodrigo" still resolves Rodrigo's avatar).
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

/**
 * The people an image request is about who were not tagged in it, by user
 * id. `repliedToBotImage`: it answers a picture Lupos posted.
 */
export async function findPeopleToDraw({
  message,
  recentMessages,
  botId,
  people,
  repliedToBotImage,
}: {
  message: Message;
  recentMessages: Collection<string, Message>;
  botId: string;
  people: ConversationPeople;
  repliedToBotImage: boolean;
}): Promise<Set<string>> {
  const drawn = new Set<string>();
  await addNamedPeople(drawn, message, botId, people);
  await addGroup(drawn, message, recentMessages, botId, people);
  addAuthor(drawn, message, repliedToBotImage);
  return drawn;
}
