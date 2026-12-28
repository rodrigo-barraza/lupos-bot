// ============================================================
// TurnReferences — the pictures a turn needs, put in order
// ============================================================
// The message's own pictures and those it replies to come first
// (ReferenceImages), then the avatars of the people it is about, then its
// emojis; Lupos's own likeness is added last, when he is to be drawn.
// ============================================================

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { Collection, Message, User } from "discord.js";
import type { MongoClient } from "mongodb";

import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import {
  type extractEmojisFromAllMessage,
  splitEmojiNameAndId,
} from "#root/services/discord/ConversationExtractor.ts";
import {
  type ImageRulesRecord,
  rulesForMessages,
  rulesForUploads,
  uploadHashesOf,
} from "#root/services/discord/ImageRules.ts";
import {
  type PicturesByMessage,
  stillAvatarUrlOf,
} from "#root/services/discord/MessagePictures.ts";
import {
  addReference,
  lookUpReferences,
  messageReferences,
  type ReferenceImage,
  referencesBlock,
} from "#root/services/discord/ReferenceImages.ts";
import type { ConversationPeople } from "#root/services/discord/ReplyTurnInput.ts";
import type { DrawingSources } from "#root/services/looks/DrawingCasts.ts";

// Canonical Lupos reference for self-portraits: a pinned still of the bot's
// Discord profile avatar. Attaching it on self-portrait intent keeps him the
// SAME recognizable wolf across renders instead of a fresh design each time
// (reference-conditioned character consistency — Gemini image generation /
// "Nano Banana": https://ai.google.dev/gemini-api/docs/image-generation).
const CANONICAL_SELF_PORTRAIT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../images/lupos-canonical-reference.png",
);
let canonicalSelfPortraitDataUrl: string | null | undefined;

function loadCanonicalSelfPortraitReference(): string | null {
  if (canonicalSelfPortraitDataUrl !== undefined) {
    return canonicalSelfPortraitDataUrl;
  }
  try {
    const imageBuffer = fs.readFileSync(CANONICAL_SELF_PORTRAIT_PATH);
    canonicalSelfPortraitDataUrl = `data:image/png;base64,${imageBuffer.toString("base64")}`;
  } catch {
    console.warn(
      `⚠️ [PromptBuilder] Canonical self-portrait reference missing at ${CANONICAL_SELF_PORTRAIT_PATH} — falling back to the live avatar URL`,
    );
    canonicalSelfPortraitDataUrl = null;
  }
  return canonicalSelfPortraitDataUrl;
}

/**
 * Bot self-portrait: attach the canonical Lupos reference last, so it
 * rides along as a reference without displacing the request's own
 * attachments. The persona's image-prompt rules tell Lupos to stay
 * faithful to it and fold his current somatic state into the prompt.
 */
export function addSelfPortrait(references: ReferenceImage[], bot: User) {
  const canonicalReference =
    loadCanonicalSelfPortraitReference() || stillAvatarUrlOf(bot);
  if (canonicalReference) {
    addReference(references, {
      url: canonicalReference,
      label: "Lupos's canonical appearance (reference — keep him consistent)",
    });
    console.log(
      `🐺 [DiscordService] Bot self-portrait detected — attaching canonical Lupos reference`,
    );
  }
}

/**
 * The rules of the pictures being edited. A picture with in-world rules
 * keeps them through every edit: found by the message that carried it, or
 * by its exact file uploaded again.
 */
async function imageRulesOf(
  localMongo: MongoClient,
  { sourceIds, uploadHashes }: DrawingSources,
): Promise<ImageRulesRecord[]> {
  try {
    return [
      ...(await rulesForMessages(localMongo, sourceIds)),
      ...(await rulesForUploads(localMongo, uploadHashes)),
    ];
  } catch (error: unknown) {
    console.warn(
      `⚠️ [PromptBuilder] Image rules lookup failed: ${(error as Error)?.message ?? error}`,
    );
    return [];
  }
}

interface Avatar {
  userId: string;
  url: string;
}

/** The message whose people are pictured, and what is known of them. */
interface AvatarSearch {
  message: Message;
  botId: string;
  /**
   * Who the message replies to, unless they are to be drawn: the reply tags
   * them by itself, and their avatar is not what it is about.
   */
  repliedUserId: string | undefined;
  people: ConversationPeople;
}

/** The avatars of everyone tagged. */
function taggedAvatars({
  message,
  botId,
  repliedUserId,
}: AvatarSearch): Avatar[] {
  const avatars: Avatar[] = [];
  if (!message.mentions) return avatars;
  for (const [id, user] of message.mentions.users) {
    // Not the bot, nor the replied-to user (if this is a reply)
    if (id === botId || id === repliedUserId) continue;
    const url = stillAvatarUrlOf(user, message.mentions.members?.get(id));
    if (url) avatars.push({ userId: id, url });
  }
  return avatars;
}

/** The avatar of someone found by name, as this server knows them. */
async function avatarOfNamed(
  matchedId: string,
  {
    message,
    people: { participantsMembersCollection, participantsUsersCollection },
  }: AvatarSearch,
): Promise<string | null | undefined> {
  // Try to get the member from the guild for their avatar
  let matchedMember = participantsMembersCollection.get(matchedId);
  if (!matchedMember && message.guild) {
    // For self-referential requests, message.member is the most reliable source
    if (matchedId === message.author?.id && message.member) {
      matchedMember = message.member || undefined;
    } else {
      matchedMember =
        (await DiscordUtilityService.retrieveMemberFromGuildById(
          message.guild,
          matchedId,
        )) || undefined;
    }
  }
  const matchedUser =
    participantsUsersCollection.get(matchedId) ||
    (matchedId === message.author?.id ? message.author : null);
  const pictured = matchedMember?.user ?? matchedUser;
  return pictured && stillAvatarUrlOf(pictured, matchedMember);
}

/**
 * Attach the avatars of the people tagged, then of those found by name, as
 * references for generate_image (no text injection — avatar URLs are
 * already per-participant in the system prompt). One per person.
 */
async function addAvatars(
  references: ReferenceImage[],
  peopleToDraw: Set<string>,
  search: AvatarSearch,
) {
  const { message, botId } = search;
  // Track which user IDs have already had their avatar added to prevent
  // duplicates across tagged mentions and untagged name-match paths.
  const avatarUserIdsAdded = new Set<string>();
  const attach = async (avatars: Avatar[]) => {
    for (const { userId, url } of avatars) {
      if (avatarUserIdsAdded.has(userId)) continue;
      avatarUserIdsAdded.add(userId);
      const userDisplayName = await DiscordUtilityService.getDisplayName(
        message,
        userId,
      );
      addReference(references, {
        url,
        label: `${userDisplayName}'s avatar/profile picture`,
      });
    }
  };
  await attach(taggedAvatars(search));

  const named: Avatar[] = [];
  for (const matchedId of peopleToDraw) {
    // Skip if already handled by @mention above
    if (avatarUserIdsAdded.has(matchedId)) continue;
    if (matchedId === botId) continue;
    const url = await avatarOfNamed(matchedId, search);
    if (url) named.push({ userId: matchedId, url });
  }
  await attach(named);
}

type MessageEmojis = Awaited<ReturnType<typeof extractEmojisFromAllMessage>>;

/** If emotion emojis are present, add them to the composition. */
async function addEmojis(
  references: ReferenceImage[],
  emojisInMessage: MessageEmojis,
) {
  if (emojisInMessage && emojisInMessage.size > 0) {
    for (const [emoji, emojiObj] of emojisInMessage.entries()) {
      const emojiObject = emojiObj as {
        url: string;
        caption?: string;
        name?: string;
      };
      if (emojiObject && emojiObject.url) {
        const emojiData = await splitEmojiNameAndId(emoji);
        const emojiName = emojiData
          ? emojiData.name
          : emojiObject.name || emoji;
        addReference(references, {
          url: emojiObject.url,
          label: `Emoji: ${emojiName}`,
          caption: emojiObject.caption,
        });
      }
    }
  }
}

/**
 * Every picture the turn is about but his own likeness, the block that
 * names those found before the avatars, and the rules they carry.
 */
export async function collectReferences({
  message,
  botId,
  repliedTo,
  recentMessages,
  people,
  peopleToDraw,
  pictures,
  hasImageAttachments,
  emojisInMessagePromise,
  localMongo,
  endStage,
}: {
  message: Message;
  botId: string;
  repliedTo: Message | null;
  recentMessages: Collection<string, Message>;
  people: ConversationPeople;
  /** Those found by name, group or self-reference (PeopleToDraw). */
  peopleToDraw: Set<string>;
  pictures: PicturesByMessage;
  hasImageAttachments: boolean;
  /** Started before the prompt was; its captions depend on nothing here. */
  emojisInMessagePromise: Promise<MessageEmojis>;
  localMongo: MongoClient;
  endStage: (stage: string) => void;
}): Promise<{
  references: ReferenceImage[];
  imageContext: string | null;
  imageRuleRecords: ImageRulesRecord[];
  /** The pictures it starts from. */
  sources: DrawingSources;
}> {
  // The message's own pictures, the one it replies to and the ones
  // further up the chain; avatars and emojis join the list below.
  const { references, sourceIds } = await messageReferences({
    message,
    repliedTo,
    pictures,
    history: recentMessages,
    botId,
  });
  const sources = {
    sourceIds,
    uploadHashes: hasImageAttachments ? await uploadHashesOf(message) : [],
  };
  const imageRuleRecords = await imageRulesOf(localMongo, sources);

  // Caption attached/replied images and describe them in the context
  await lookUpReferences(references, localMongo, { askedBy: message });
  const imageContext = referencesBlock(references);
  endStage("refs");

  const repliedUserId = repliedTo?.author?.id;
  await addAvatars(references, peopleToDraw, {
    message,
    botId,
    repliedUserId:
      repliedUserId && !peopleToDraw.has(repliedUserId)
        ? repliedUserId
        : undefined,
    people,
  });
  endStage("avatars");

  const emojisInMessage = await emojisInMessagePromise;
  endStage("emoji");
  await addEmojis(references, emojisInMessage);

  return { references, imageContext, imageRuleRecords, sources };
}
