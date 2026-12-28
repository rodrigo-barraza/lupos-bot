// ============================================================
// PromptBuilder — AI prompt assembly for agent replies
// ============================================================
// Puts a turn together, in order: where Lupos is and who is there
// (PromptSections), whose likeness a drawing needs (PeopleToDraw), the
// pictures (TurnReferences) and the context Prism assembles the prompt from
// (AgentContext). AgentTurnReply asks the agent and reads its answer.
// ============================================================

import type { Attachment, Collection, Embed, Message, User } from "discord.js";
import type { MongoClient } from "mongodb";

import LogFormatter from "#root/formatters/LogFormatter.ts";
import AIService from "#root/services/AIService.ts";
import type { ChatMessage } from "#root/services/AIService.ts";
import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import {
  buildAgentContext,
  serverLoreFor,
} from "#root/services/discord/AgentContext.ts";
import {
  type PreparedTurn,
  runReplyTurn,
} from "#root/services/discord/AgentTurnReply.ts";
import { extractEmojisFromAllMessage } from "#root/services/discord/ConversationExtractor.ts";
import DiscordState from "#root/services/discord/DiscordState.ts";
import {
  type GeneratedReply,
  NO_REPLY,
} from "#root/services/discord/GeneratedReply.ts";
import {
  hasBotSelfPortraitRegex,
  isAdditiveEditRequest,
  mightBeImageRequest,
} from "#root/services/discord/ImageIntent.ts";
import type { PicturesByMessage } from "#root/services/discord/MessagePictures.ts";
import {
  castIdsOf,
  findPeopleToDraw,
  wordsOf,
} from "#root/services/discord/PeopleToDraw.ts";
import PrepTimings from "#root/services/discord/PrepTimings.ts";
import {
  describeAuthor,
  describeEmojis,
  describeOthers,
  describePlace,
  participantUserIdsOf,
} from "#root/services/discord/PromptSections.ts";
import { attachReferences } from "#root/services/discord/ReferenceImages.ts";
import type {
  ConversationPeople,
  ReplyTurnInput,
} from "#root/services/discord/ReplyTurnInput.ts";
import {
  addSelfPortrait,
  collectReferences,
} from "#root/services/discord/TurnReferences.ts";
import { castForTurn } from "#root/services/looks/TurnCast.ts";
import { prefetch } from "#root/utilities/PromiseMemo.ts";

/**
 * Start the caption of the picture the trigger replies to, as soon as the
 * history slice this turn extracts is chosen, when that message is not in
 * the slice (the extraction captions those). Picks the picture
 * ReferenceImages will; a mismatch would only cost an unused caption.
 * Fire-and-forget; never throws.
 */
export function prefetchRepliedImageCaption({
  message,
  recentMessages,
  extractedMessageIds,
  localMongo,
}: {
  message: Message;
  recentMessages: Collection<string, Message>;
  extractedMessageIds: Set<string>;
  localMongo: MongoClient;
}): void {
  prefetch(async () => {
    const referenceId = message.reference?.messageId;
    if (!referenceId || extractedMessageIds.has(referenceId)) return;
    const referenced =
      recentMessages.get(referenceId) ??
      message.channel?.messages?.cache?.get(referenceId);
    const image = referenced?.attachments?.find(
      (attachment: Attachment) =>
        !!attachment.contentType?.startsWith("image/"),
    );
    if (!image) return;
    await AIService.captionImages([image.url], localMongo, "IMAGE", {
      askedBy: message,
    });
  });
}

/**
 * The message this one replies to. Taken from the fetched history when it
 * is there (the history fetch evicts recent messages from discord.js's
 * cache, so the lookup would otherwise be a REST call).
 */
async function repliedToMessage(
  message: Message,
  recentMessages: Collection<string, Message>,
): Promise<Message | null> {
  if (!message.reference?.messageId) return null;
  return (
    recentMessages.get(message.reference.messageId) ??
    (await DiscordUtilityService.retrieveMessageReferenceFromMessage(
      message,
    )) ??
    null
  );
}

/**
 * Is this a reply to one of the bot's own messages that carries media
 * (i.e. a generated image the capture block will pick up)? If so,
 * the replied-to image is what the user is talking about — the
 * self-reference tier must NOT hijack the request by attaching the
 * author's avatar (dative phrasings like "make me a bigger version"
 * false-positive as self-references and used to swap the subject from
 * the generated image to the user's profile picture).
 */
function isBotImage(repliedTo: Message | null, botId: string): boolean {
  return (
    repliedTo?.author?.id === botId &&
    Boolean(
      repliedTo.attachments?.some(
        (attachment: Attachment) =>
          attachment.contentType?.startsWith("image/") ||
          attachment.contentType?.startsWith("video/"),
      ) ||
      repliedTo.embeds?.some(
        (embed: Embed) => embed.image || embed.thumbnail || embed.video,
      ),
    )
  );
}

/** Whether a drawing is asked for, and of whom. */
async function readDrawing({
  message,
  messageText,
  hasImageAttachments,
  recentMessages,
  repliedTo,
  botId,
  people,
}: {
  message: Message;
  /** The message's words, in lower case. */
  messageText: string;
  hasImageAttachments: boolean;
  recentMessages: Collection<string, Message>;
  repliedTo: Message | null;
  botId: string;
  people: ConversationPeople;
}): Promise<{
  /** The people it is about who were not tagged, by user id. */
  peopleToDraw: Set<string>;
  isBotSelfPortraitRequest: boolean;
  isDrawing: boolean;
}> {
  const repliedToBotImage = isBotImage(repliedTo, botId);

  // Additive edits on a bot-image reply ("add me to this", "PUT MORE
  // CHATTERS IN") carry image intent without any draw-verb — without
  // this term the gate misses them and group/self detection never runs,
  // so the request reaches the model with zero avatar references.
  const isLikelyImageRequest =
    hasImageAttachments ||
    mightBeImageRequest(messageText) ||
    (repliedToBotImage && isAdditiveEditRequest(messageText));

  const peopleToDraw = isLikelyImageRequest
    ? await findPeopleToDraw({
        message,
        recentMessages,
        botId,
        people,
        repliedTo,
        repliedToBotImage,
      })
    : new Set<string>();

  // Detect the bot being asked to draw ITSELF ("draw yourself", "take a
  // selfie") — the canonical reference gets attached after the
  // others, so Lupos stays the same recognizable wolf across self-portraits.
  // Deliberately NOT gated on isLikelyImageRequest: selfie phrasings
  // ("take a selfie") carry image intent without a draw-verb, and the
  // regex is itself image-specific. Skipped for replies to bot images for
  // the reason isBotImage gives: the replied-to image is the subject.
  const isBotSelfPortraitRequest =
    !repliedToBotImage && hasBotSelfPortraitRegex(wordsOf(message));
  return {
    peopleToDraw,
    isBotSelfPortraitRequest,
    isDrawing: isLikelyImageRequest,
  };
}

/** What the agent is sent, and what reading its answer needs of the prompt. */
async function buildPrompt(
  { replyMode, ...input }: Omit<ReplyTurnInput, "timings">,
  bot: User,
  emojisInMessagePromise: ReturnType<typeof extractEmojisFromAllMessage>,
  endStage: (stage: string) => void,
): Promise<
  Pick<
    PreparedTurn,
    | "repliedTo"
    | "conversation"
    | "agentContext"
    | "participantUserIds"
    | "imageRuleRecords"
  >
> {
  const { localMongo, session } = input;
  const { message, recentMessages } = input.queuedDatum;
  const serverContext = serverLoreFor(message, recentMessages);
  let systemPrompt = await describeAuthor(
    describePlace(message, bot),
    message,
    recentMessages,
    input,
  );

  // Cheap heuristic: might the user be asking for image generation?
  // This avoids two expensive AI calls (name extraction + group detection)
  // on every message. The agent still decides autonomously — this just
  // controls whether we pre-fetch avatars and detect group refs.
  const messageText = wordsOf(message).toLowerCase();
  const hasImageAttachments = !!message.attachments?.some((attachment) =>
    attachment.contentType?.startsWith("image/"),
  );
  endStage("dossier");

  const repliedTo = await repliedToMessage(message, recentMessages);
  const { peopleToDraw, isBotSelfPortraitRequest, isDrawing } =
    await readDrawing({
      message,
      messageText,
      hasImageAttachments,
      recentMessages,
      repliedTo,
      botId: bot.id,
      people: input,
    });

  systemPrompt += describeOthers(message, recentMessages, input);
  systemPrompt += describeEmojis(input.messagesEmojisCollection);
  const participantUserIds = participantUserIdsOf(message, input, session);

  const { references, imageContext, imageRuleRecords, sources } =
    await collectReferences({
      message,
      botId: bot.id,
      repliedTo,
      recentMessages,
      people: input,
      peopleToDraw,
      pictures: input.messagesImagesCollection as unknown as PicturesByMessage,
      hasImageAttachments,
      emojisInMessagePromise,
      localMongo,
      endStage,
    });
  // "Make it night time" asks for no person, and is still an edit of a
  // drawing whose people stay as they are.
  const cast = await castForTurn({
    guild: message.guild,
    userIds: isDrawing ? castIdsOf(message, peopleToDraw, repliedTo) : [],
    sources,
    mongo: localMongo,
  });
  const agentContext = await buildAgentContext({
    message,
    isAddressed: replyMode !== "ambient",
    cast,
    systemPrompt,
    serverContext,
    imageContext,
    participantUserIds,
    imageRuleRecords,
    messageText,
  });

  if (isBotSelfPortraitRequest) addSelfPortrait(references, bot);
  // No system prompt injected here — Prism's SystemPromptAssembler
  // builds the complete prompt (persona + agentContext blocks). The
  // agent and the generate_image tool read the references off the turn
  // being answered.
  const conversation = attachReferences(
    [...(input.conversation || [])] as unknown as ChatMessage[],
    references,
    message.id,
  );

  return {
    repliedTo,
    conversation,
    agentContext,
    participantUserIds,
    imageRuleRecords,
  };
}

/** Logs why a turn failed: nothing is posted. */
function nothingAfter(error: unknown): GeneratedReply {
  // PrismService's AgentTurnAbortedError, matched by name so test
  // mocks of PrismService (default export only) keep working.
  if ((error as Error)?.name === "AgentTurnAbortedError") {
    // Trigger deleted mid-turn — the Prism turn was stopped; nothing
    // gets posted (replyMessage sees the cancellation).
    console.log(
      `🗑️ [DiscordService] ${(error as Error).message} — reply abandoned.`,
    );
    return NO_REPLY;
  }
  console.error(...LogFormatter.error("buildAndGenerateReply", error as Error));
  // Silence for an ambient turn; whoever asked is told that it failed
  // (replyMessage, whenever an answer comes back empty).
  return NO_REPLY;
}

/**
 * Builds the prompt of a turn and runs it: what to post, or why nothing
 * is. Never throws; a turn that fails comes back empty.
 */
export async function buildAndGenerateReply({
  replyMode = "mention",
  timings = new PrepTimings(),
  ...input
}: ReplyTurnInput): Promise<GeneratedReply> {
  const promptStartedAt = performance.now();
  let stageStartedAt = promptStartedAt;
  /** Record the stage that ends now (it began where the last one ended). */
  const endStage = (stage: string) => {
    const now = performance.now();
    timings.record(stage, now - stageStartedAt);
    stageStartedAt = now;
  };
  const { message } = input.queuedDatum;
  const bot = message.client.user;
  // The trigger's custom emojis ride as reference images. Started now,
  // awaited where they are added (TurnReferences) — the captions don't
  // depend on anything in between.
  const emojisInMessagePromise = extractEmojisFromAllMessage(
    message,
    input.localMongo,
    { askedBy: message, shown: true },
  );
  emojisInMessagePromise.catch(() => {}); // surfaces at its await
  try {
    const prompt = await buildPrompt(
      { ...input, replyMode },
      bot,
      emojisInMessagePromise,
      endStage,
    );

    // Check if message was deleted before starting expensive agent call
    if (DiscordState.isMessageCancelled(message.id)) {
      console.log(
        `🗑️ [DiscordService] Message ${message.id} was deleted before agent call, aborting.`,
      );
      return NO_REPLY;
    }

    return await runReplyTurn({
      ...prompt,
      message,
      bot,
      replyMode,
      session: input.session,
      steering: input.steering,
      statusTracker: input.statusTracker,
      timings,
      promptStartedAt,
    });
  } catch (error: unknown) {
    return nothingAfter(error);
  }
}
