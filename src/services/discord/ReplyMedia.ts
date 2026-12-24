// ============================================================
// ReplyMedia — the files a reply carries
// ============================================================
// Pictures, clips and recordings his tools made, fetched from where they
// are kept and attached to the reply. One that will not attach is posted
// as its link when anyone can open that link; otherwise the reply says so
// in words. The address of a service on the home network is never posted.
// ============================================================

import type { AttachmentPayload } from "discord.js";

import config from "#root/config.ts";
import { isPublicUrl, readCapped } from "#root/utilities/GuardedFetch.ts";
import { inferExtension } from "#root/utilities/MediaExtensions.ts";
import { characterBoundary } from "#root/utilities/strings.ts";

const FETCH_TIMEOUT_MS = 30_000;
const RETRY_DELAY_MS = 1_000;

/** Discord's limit for one message's text. */
export const MESSAGE_MAX_CHARS = 2000;

type MediaKind = "picture" | "clip" | "recording";

/**
 * The extensions each kind is attached under, the first for a file whose
 * type and link both say nothing: Discord plays a file by its name.
 */
const EXTENSIONS: Record<MediaKind, string[]> = {
  picture: ["png", "jpg", "jpeg", "gif", "webp", "avif", "apng", "svg"],
  clip: ["mp4", "webm", "mov", "m4v", "mkv", "gif"],
  recording: ["wav", "mp3", "ogg", "oga", "opus", "webm", "m4a", "aac", "flac"],
};

/** Something his tools made for the reply. */
interface MadeMedia {
  kind: MediaKind;
  /** Where it is kept, when it is kept anywhere. */
  reference: string | null;
  /** Null when it could not be fetched or is over the upload limit. */
  file: AttachmentPayload | null;
}

/** What a reply attaches, and what it says about what it could not. */
export interface ReplyMedia {
  files: AttachmentPayload[];
  notes: string[];
  /** What it says instead when Discord refuses the files. */
  notesForRefusedFiles: () => Promise<string[]>;
}

/**
 * A media reference as a link this process can open: tools name a public
 * link or a `minio://` reference, which Prism's file endpoint serves.
 */
function fetchableUrl(reference: string): string {
  return reference.startsWith("minio://")
    ? `${config.PRISM_API_URL}/files/${reference.replace("minio://", "")}`
    : reference;
}

/**
 * One request, and a second when the first met a passing fault: the
 * connection broke or the server answered 5xx. A request that ran out of
 * time would only do so again.
 */
async function fetchPatiently(url: string): Promise<Response> {
  const request = () =>
    fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  try {
    const response = await request();
    if (response.status < 500) return response;
    await response.body?.cancel().catch(() => {});
  } catch (error: unknown) {
    if ((error as Error)?.name === "TimeoutError") throw error;
  }
  await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
  return request();
}

/** Download a tool's file for attaching. Null when it can't be. */
async function fetchAttachable(
  reference: string,
  uploadLimitBytes: number,
): Promise<{ buffer: Buffer; contentType: string | null } | null> {
  try {
    const response = await fetchPatiently(fetchableUrl(reference));
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${response.status}`);
    }
    return {
      buffer: await readCapped(response, uploadLimitBytes),
      contentType: response.headers.get("content-type"),
    };
  } catch (error: unknown) {
    console.error(`[ReplyMedia] Could not attach ${reference}:`, error);
    return null;
  }
}

function extensionOf(
  kind: MediaKind,
  contentType: string | null,
  reference: string,
): string {
  const inferred = inferExtension(contentType, reference);
  return EXTENSIONS[kind].includes(inferred) ? inferred : EXTENSIONS[kind][0];
}

/**
 * What the reply says of something it does not attach: its link when
 * anyone can open that and it fits in a message, else plain words.
 */
async function inWords({ kind, reference }: MadeMedia): Promise<string> {
  const postable =
    reference !== null &&
    reference.length <= MESSAGE_MAX_CHARS &&
    (await isPublicUrl(reference));
  return postable
    ? reference
    : `I made the ${kind}, but I couldn't post it here.`;
}

/**
 * Name and describe a picture by the prompt it was drawn from, so a later
 * rebuild of the conversation can say what it shows.
 */
const describedBy = (prompt: string) => ({
  name: prompt.slice(0, characterBoundary(prompt, 240)),
  description: prompt.slice(0, characterBoundary(prompt, 1000)),
});

/** Gather everything the reply attaches, fetching the files side by side. */
export async function gatherMedia({
  image,
  imagePrompt,
  audioRef,
  videoUrl,
  imageUrl,
  uploadLimitBytes,
}: {
  image: Buffer | null;
  imagePrompt: string | null;
  audioRef?: string | null;
  videoUrl?: string | null;
  imageUrl?: string | null;
  uploadLimitBytes: number;
}): Promise<ReplyMedia> {
  const attach = async (
    kind: MediaKind,
    reference: string | null | undefined,
    { name, description }: { name: string; description: string },
  ): Promise<MadeMedia[]> => {
    if (!reference) return [];
    const media = await fetchAttachable(reference, uploadLimitBytes);
    const file = media && {
      attachment: media.buffer,
      name: `${name}.${extensionOf(kind, media.contentType, reference)}`,
      description,
    };
    return [{ kind, reference, file }];
  };
  const drawn = imagePrompt ? describedBy(imagePrompt) : null;
  const inline: MadeMedia[] = [];
  if (image) {
    const { name, description } = drawn ?? { name: "lupos", description: "" };
    const fits = image.length <= uploadLimitBytes;
    inline.push({
      kind: "picture",
      reference: null,
      file: fits
        ? { attachment: image, name: `${name}.png`, description }
        : null,
    });
  }
  const fetched = await Promise.all([
    attach("recording", audioRef, {
      name: new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14),
      description: "Generated audio",
    }),
    attach("clip", videoUrl, { name: "clip", description: "Video clip" }),
    attach(
      "picture",
      imageUrl,
      drawn ?? { name: "image", description: "Generated image" },
    ),
  ]);
  const made = [...inline, ...fetched.flat()];
  return {
    files: made.flatMap(({ file }) => file ?? []),
    notes: await Promise.all(made.filter(({ file }) => !file).map(inWords)),
    notesForRefusedFiles: () =>
      Promise.all(made.filter(({ file }) => file).map(inWords)),
  };
}
