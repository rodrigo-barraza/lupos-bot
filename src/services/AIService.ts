import path from "path";
import crypto from "crypto";

import { MONGO_DB_NAME } from "#root/constants.ts";
import { MODEL_IDS } from "@rodrigo-barraza/utilities-library/taxonomy";

import utilities from "#root/utilities.ts";
import BoundedMap from "#root/utilities/BoundedMap.ts";
import {
  guardedFetch,
  readCapped,
  RefusedUrlError,
} from "#root/utilities/GuardedFetch.ts";
import PromiseMemo from "#root/utilities/PromiseMemo.ts";
import { traceIdOf } from "#root/utilities/traceIds.ts";

import PrismService from "#root/services/PrismService.ts";
import CurrentService from "#root/services/CurrentService.ts";

import { Message } from "discord.js";
import { MongoClient } from "mongodb";

export interface CaptionMapObject {
  hash: string;
  url: string;
  caption: string;
  fileType: string | null;
  userId: string | null;
  model: string | null;
  provider: string | null;
  cached: boolean;
}

export interface TranscriptionMapObject {
  hash: string;
  url: string;
  transcription: string;
  type: string | null;
  cached: boolean;
}

export interface ChatMessage {
  role: string;
  name?: string;
  content: string;
  images?: string[];
}

/** Whose message a request is made for: Prism books it under them. */
export interface AskedFor {
  /** Defaults to the message whose turn is running. */
  askedBy?: Message;
}

export interface CaptionOptions extends AskedFor {
  /**
   * The picture itself goes along with the request, so its description
   * only helps: a new one is written for the next time, not waited for.
   */
  shown?: boolean;
}

/** The member and the trace Prism books a request under. */
export interface Booking {
  username: string;
  traceId: string;
}

export interface GenerateVisionOptions {
  model?: string;
  provider?: string;
  booking?: Booking;
}

/**
 * Why there is nothing to look at behind a link: its file is gone, broken
 * or too large, or its address is one the guard will not open.
 */
export type PictureFailure = "unreadable" | "refused";

export interface CaptionedImages {
  images: string[];
  imagesMap: Map<string, CaptionMapObject>;
  /** The links known not to open. One still being looked up is in neither. */
  failed: Map<string, PictureFailure>;
}

/**
 * Maps caption type → MongoDB collection name.
 * Adding a new type is a single-line addition.
 */
interface CaptionResult {
  caption: string;
  mapObject: CaptionMapObject;
  hash: string;
}

// In-flight and just-finished captions per (type, url). A caption is
// already persisted by content hash in Mongo; this only saves the second
// download + lookup, and lets a prefetch and its real call share one
// vision request. Failures are never kept (PromiseMemo).
const captionMemo = new PromiseMemo<CaptionResult>(500, 5 * 60 * 1000);
/** When each of them was begun. */
const captionStarts = new BoundedMap<string, number>(500, 5 * 60 * 1000);

/** A picture whose file could not be opened. */
class UnreadableImageError extends Error {}

// A caption is an extra: when the database does not answer in this time
// the picture goes without one, instead of the answer waiting on it.
const CAPTION_LOOKUP_TIMEOUT_MS = 3_000;

// How long after it was begun a description is waited for: enough to find a
// kept one when the picture is shown as well, enough to have one written
// when the words are all he gets.
const SHOWN_CAPTION_WAIT_MS = 1_500;
const CAPTION_WAIT_MS = 10_000;

// The most a speech-to-text request takes.
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

const CAPTION_COLLECTION_MAP = {
  IMAGE: "ImageCaptions",
  EMOJI: "EmojiCaptions",
  STICKER: "StickerCaptions",
  VIDEO: "VideoCaptions",
  AVATAR: "AvatarCaptions",
  BANNER: "BannerCaptions",
};

/** `work`'s answer, or a rejection when it takes longer than `ms`. */
async function answerWithin<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const tooLate = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`no answer within ${ms} ms`)),
      ms,
    );
  });
  try {
    return await Promise.race([work, tooLate]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A request for a picture: a verb that only means drawing, or "make",
 * "create" or "generate" with a picture for its object. Those three alone
 * ask for anything at all ("make it make sense").
 */
const PICTURE_REQUEST =
  /\b(?:draw|paint|sketch|illustrate)\b|\b(?:make|create|generate)\b.{0,80}\b(?:image|picture|pic|photo|painting|illustration|art|artwork|portrait|drawing|sketch|selfie|avatar|pfp|logo|poster|wallpaper|meme|gif|sticker|emoji)s?\b/i;

const AIService = {
  /**
   * Returns trace params for PrismService calls.
   * Generates a traceId locally on the first call per message cycle
   * and reuses it for subsequent calls (CurrentService.clearTraceId()
   * resets at the start of each cycle).
   */
  _getTraceParams(askedBy?: Message): { traceId: string } {
    if (askedBy) return { traceId: traceIdOf(askedBy) };
    let traceId = CurrentService.getTraceId();
    if (!traceId) {
      traceId = crypto.randomUUID();
      CurrentService.setTraceId(traceId);
    }
    return { traceId };
  },
  /**
   * The Discord username a request is booked under: the asker's, else the
   * running turn's, with "lupos" fallback.
   */
  _getDiscordUsername(askedBy?: Message): string {
    const discordMessage = (askedBy ?? CurrentService.getMessage()) as
      | Message
      | null
      | undefined;
    return discordMessage?.author?.username || "lupos";
  },
  /**
   * Who pays for the work that starts now. Taken before its first await
   * and handed on: by the time a slow download ends, the running turn can
   * be somebody else's.
   */
  _bookingFor(askedBy?: Message): Booking {
    return {
      username: AIService._getDiscordUsername(askedBy),
      ...AIService._getTraceParams(askedBy),
    };
  },
  // Base Image-to-Text Generation (Captioning) — via Prism
  async generateVision(
    imageUrl: string,
    text: string,
    { model, provider, booking }: GenerateVisionOptions = {},
  ): Promise<{
    response: { choices: Array<{ message: { content: string } }> } | null;
    model: string;
    provider: string;
    error: Error | null;
  }> {
    try {
      const result = (await PrismService.captionImage({
        images: imageUrl,
        prompt: text || "What's in this image?",
        provider: provider || "google",
        model: model || MODEL_IDS.geminiFlash,
        ...(booking ?? AIService._bookingFor()),
      })) as { text?: string; model?: string; provider?: string };

      return {
        response: { choices: [{ message: { content: result.text || "" } }] },
        model: result.model || model || MODEL_IDS.geminiFlash,
        provider: result.provider || provider || "google",
        error: null,
      };
    } catch (error: unknown) {
      const wrappedError =
        error instanceof Error ? error : new Error(String(error));
      return {
        response: null,
        model: model || MODEL_IDS.geminiFlash,
        provider: provider || "google",
        error: wrappedError,
      };
    }
  },
  // Base Speech-to-Text Generation (Transcription) — via Prism
  async transcribeSpeech(
    audioUrl: string,
    _messageId: string,
    _index: number,
    booking: Booking = AIService._bookingFor(),
  ): Promise<string> {
    // Parse the URL to get just the filename without query parameters
    const url = new URL(audioUrl);
    const filename = path.basename(url.pathname);

    // Download the audio file into memory (no disk write needed)
    const audioFile = await guardedFetch(audioUrl, {
      signal: AbortSignal.timeout(30_000),
    });
    if (!audioFile.ok) {
      await audioFile.body?.cancel().catch(() => {});
      throw new Error(
        `Failed to download audio ${audioUrl}: HTTP ${audioFile.status}`,
      );
    }
    const audioBuffer = await readCapped(audioFile, MAX_AUDIO_BYTES);

    // Determine MIME type from file extension
    const ext = path.extname(filename).toLowerCase().replace(".", "");
    const mimeMap = {
      mp3: "audio/mpeg",
      wav: "audio/wav",
      ogg: "audio/ogg",
      webm: "audio/webm",
      m4a: "audio/mp4",
      flac: "audio/flac",
    };
    const mimeType = mimeMap[ext as keyof typeof mimeMap] || "audio/wav";

    // Transcribe via Prism
    const result = (await PrismService.transcribeAudio({
      audio: audioBuffer,
      mimeType,
      provider: "openai",
      ...booking,
    })) as { text?: string };

    const transcription = (result.text || "").trim().replace(/\n+/g, " ");
    return transcription;
  },
  // Caption images and store data in MongoDB. Each (type, url) is
  // captioned once at a time and its caption reused for a few minutes
  // (captionMemo), so a caption prefetched as a message is accepted is
  // joined here, not started again.
  // Never throws: a picture whose description failed or is still being
  // written is missing from the result, and the caller shows it without.
  async captionImages(
    imageUrls: string[],
    localMongo: MongoClient,
    type: string,
    { askedBy, shown = false }: CaptionOptions = {},
  ): Promise<CaptionedImages> {
    const captioned: CaptionedImages = {
      images: [],
      imagesMap: new Map(),
      failed: new Map(),
    };
    if (!(type in CAPTION_COLLECTION_MAP) || !imageUrls?.length) {
      return captioned;
    }
    const booking = AIService._bookingFor(askedBy);
    const waitMs = shown ? SHOWN_CAPTION_WAIT_MS : CAPTION_WAIT_MS;
    const describe = (imageUrl: string) =>
      AIService._captionOneImage(imageUrl, localMongo, type, booking).catch(
        (error: unknown) => {
          console.warn(
            `🖼️ [AIService] No ${type} caption for ${imageUrl}: ${(error as Error)?.message ?? error}`,
          );
          throw error;
        },
      );
    // Process all images in parallel — each checks cache first,
    // then fires vision call only for uncached images
    const results = await Promise.all(
      imageUrls.map((imageUrl) => {
        const key = `${type}\u0000${imageUrl}`;
        const caption = captionMemo.get(key, () => {
          captionStarts.set(key, Date.now());
          return describe(imageUrl);
        });
        // Every step of a turn that asks for it shares the one wait.
        const waitedMs = Date.now() - (captionStarts.get(key) ?? Date.now());
        return answerWithin(Math.max(0, waitMs - waitedMs), caption).catch(
          (error: unknown) => {
            if (error instanceof UnreadableImageError) {
              captioned.failed.set(imageUrl, "unreadable");
            } else if (error instanceof RefusedUrlError) {
              captioned.failed.set(imageUrl, "refused");
            }
            return null;
          },
        );
      }),
    );
    for (const result of results) {
      if (result) {
        captioned.images.push(result.caption);
        captioned.imagesMap.set(result.hash, result.mapObject);
      }
    }
    return captioned;
  },
  /** One image's caption: the Mongo cache by content hash, else a vision call. */
  async _captionOneImage(
    imageUrl: string,
    localMongo: MongoClient,
    type: string,
    booking: Booking,
  ): Promise<CaptionResult> {
    const collection = localMongo
      .db(MONGO_DB_NAME)
      .collection(
        CAPTION_COLLECTION_MAP[type as keyof typeof CAPTION_COLLECTION_MAP],
      );
    const hashResult = await utilities.generateFileHash(imageUrl);
    if (!hashResult) {
      throw new UnreadableImageError("the file could not be opened");
    }
    const { hash, fileType } = hashResult;
    const existingImage = await answerWithin(
      CAPTION_LOOKUP_TIMEOUT_MS,
      collection.findOne({ hash }),
    );

    if (existingImage) {
      const mapObject = {
        hash,
        url: imageUrl,
        caption: existingImage.caption,
        fileType,
        userId: existingImage.userId,
        model: existingImage.model || null,
        provider: existingImage.provider || null,
        cached: true,
      };
      return {
        caption: existingImage.caption as string,
        mapObject,
        hash,
      };
    }

    // Uncached — fire vision call
    const prompt = `Describe this ${type.toLowerCase()}. Make no mention about the quality, resolution, or pixelation.`;
    const { response, model, provider, error } =
      await AIService.generateVision(imageUrl, prompt, { booking });
    const caption = response?.choices[0]?.message?.content;
    if (!caption) {
      throw error ?? new Error("the vision model answered nothing");
    }
    const described = { hash, url: imageUrl, caption, fileType, userId: null };
    // Kept for the next time; this answer has its caption either way.
    collection
      .insertOne({ ...described, type, model, provider, createdAt: new Date() })
      .catch((insertError: unknown) => {
        console.warn(
          `🖼️ [AIService] Caption not kept: ${(insertError as Error)?.message ?? insertError}`,
        );
      });
    return {
      caption,
      mapObject: { ...described, model, provider, cached: false },
      hash,
    };
  },
  // Transcribe audio files from URLs and store data in MongoDB
  async transcribeAudioUrls(
    audioUrls: string[],
    messageId: string,
    localMongo: MongoClient,
    { askedBy }: AskedFor = {},
  ): Promise<{
    transcriptionsMap: Map<string, TranscriptionMapObject>;
  }> {
    const booking = AIService._bookingFor(askedBy);
    const transcriptionsMap = new Map<string, TranscriptionMapObject>();
    const db = localMongo.db(MONGO_DB_NAME);
    const collection = db.collection("AudioTranscriptions");
    let existingAudio:
      | import("mongodb").WithId<import("mongodb").Document>
      | null;
    if (audioUrls?.length) {
      let index = 0;
      for (const audioUrl of audioUrls) {
        index++;
        const hashResult = await utilities
          .generateFileHash(audioUrl)
          .catch(() => null);
        if (!hashResult) continue;
        const { hash, fileType } = hashResult;
        existingAudio = await collection.findOne({ hash });

        if (!existingAudio) {
          const transcription = await AIService.transcribeSpeech(
            audioUrl,
            messageId,
            index,
            booking,
          );
          // Kept for the next time; this answer has its words either way.
          await collection
            .insertOne({
              hash,
              url: audioUrl,
              transcription: transcription,
              type: fileType,
              createdAt: new Date(),
            })
            .catch((error: unknown) => {
              console.warn(
                `🎙️ [AIService] Transcription not kept: ${(error as Error)?.message ?? error}`,
              );
            });
          const mapObject = {
            hash,
            url: audioUrl,
            transcription: transcription,
            type: fileType,
            cached: false,
          };
          transcriptionsMap.set(hash, mapObject);
        } else {
          const mapObject = {
            hash,
            url: audioUrl,
            transcription: existingAudio.transcription,
            type: fileType,
            cached: true,
          };
          transcriptionsMap.set(hash, mapObject);
        }
      }
    }
    return { transcriptionsMap };
  },

  async generateTextDetermineHowManyMessagesToFetch(
    content: string,
    _message: Message,
    _messageCountText: string,
  ): Promise<number> {
    // Fully deterministic — the old AI prompt's decision rules were keyword-based,
    // so we replicate them exactly without an LLM call.
    const strippedContent = content
      .replace(/<@\d+>/g, "")
      .trim()
      .toLowerCase();

    // MICRO/MINIMAL: standalone image requests need minimal context
    const isImageRequest = PICTURE_REQUEST.test(strippedContent);
    const refersToConversation =
      /\b(conversation|we talked|earlier|before|what was|what did|summarize|recap|context|going on|been discussing|you said|he said|she said|they said)\b/i.test(
        strippedContent,
      );

    if (isImageRequest && !refersToConversation) {
      return 5;
    }

    // MAXIMAL: explicit full-context requests
    if (
      /\b(everything we.*discussed|the whole conversation|full conversation|everything|entire chat|all messages)\b/i.test(
        strippedContent,
      )
    ) {
      return 100;
    }

    // LARGE: summary, "all", "our conversation", specific time ranges
    if (
      /\b(summarize|recap|our conversation|what we talked about|what.* been (saying|discussing|talking)|today|this morning|this afternoon|this evening|last few hours)\b/i.test(
        strippedContent,
      )
    ) {
      return 75;
    }

    // LARGE: mentions earlier/before with conversation reference
    if (refersToConversation) {
      return 75;
    }

    // DEFAULT: enough ambient channel context to read the room — who's
    // talking, running bits, the current topic — not just the trigger.
    return 50;
  },
};

export default AIService;
