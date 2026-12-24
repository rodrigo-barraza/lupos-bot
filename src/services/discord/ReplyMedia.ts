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
import { isInternalAddress } from "#root/utilities/GuardedFetch.ts";

const FETCH_TIMEOUT_MS = 30_000;
const RETRY_DELAY_MS = 1_000;

type MediaKind = "picture" | "clip" | "recording";

interface AttachableMedia {
  /** Null when the file could not be fetched or is over the upload limit. */
  buffer: Buffer | null;
  contentType: string;
}

/** What a reply attaches, and what it says about what it could not. */
export interface ReplyMedia {
  files: AttachmentPayload[];
  notes: string[];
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

/** Whether a member's browser could open the link. */
function isPublicUrl(reference: string): boolean {
  let url: URL;
  try {
    url = new URL(reference);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  const host = url.hostname;
  if (/^[\d.]+$|^\[/.test(host)) return !isInternalAddress(host);
  return host.includes(".") && !/\.(?:local|lan|internal|home)$/.test(host);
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
  } catch (error: unknown) {
    if ((error as Error)?.name === "TimeoutError") throw error;
  }
  await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
  return request();
}

/** Download a tool's file for attaching. Never throws. */
async function fetchAttachable(
  reference: string,
  uploadLimitBytes: number,
): Promise<AttachableMedia> {
  const nothing = { buffer: null, contentType: "" };
  try {
    const response = await fetchPatiently(fetchableUrl(reference));
    if (!response.ok) {
      console.error(
        `[ReplyMedia] Failed to fetch ${reference}: ${response.status}`,
      );
      return nothing;
    }
    const announced = Number(response.headers.get("content-length") ?? 0);
    if (announced > uploadLimitBytes) return nothing;
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > uploadLimitBytes) return nothing;
    return {
      buffer,
      contentType: response.headers.get("content-type") ?? "",
    };
  } catch (error: unknown) {
    console.error(`[ReplyMedia] Error fetching ${reference}:`, error);
    return nothing;
  }
}

const AUDIO_EXTENSIONS = ["mp3", "ogg", "webm", "wav", "m4a", "flac"];

function audioExtension(contentType: string, reference: string): string {
  if (/mpeg|mp3/.test(contentType)) return "mp3";
  const named = /ogg|webm|wav/.exec(contentType)?.[0];
  if (named) return named;
  // File stores often answer application/octet-stream; the link knows.
  const own = reference.split("?")[0].split(".").pop()?.toLowerCase() ?? "";
  return AUDIO_EXTENSIONS.includes(own) ? own : "wav";
}

function videoExtension(contentType: string): string {
  if (contentType.includes("webm")) return "webm";
  return contentType.includes("quicktime") ? "mov" : "mp4";
}

function imageExtension(contentType: string): string {
  const named = /gif|jpeg|webp|svg/.exec(contentType)?.[0] ?? "png";
  return named === "jpeg" ? "jpg" : named;
}

/**
 * Name and describe a picture by the prompt it was drawn from, so a later
 * rebuild of the conversation can say what it shows.
 */
const describedBy = (prompt: string) => ({
  prefix: prompt.substring(0, 240),
  description: prompt.substring(0, 1000),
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
  const notes: string[] = [];
  const attach = async (
    kind: MediaKind,
    reference: string | null | undefined,
    describe: (contentType: string) => { name: string; description: string },
  ): Promise<AttachmentPayload[]> => {
    if (!reference) return [];
    const media = await fetchAttachable(reference, uploadLimitBytes);
    if (media.buffer) {
      return [{ attachment: media.buffer, ...describe(media.contentType) }];
    }
    notes.push(
      isPublicUrl(reference)
        ? reference
        : `I made the ${kind}, but I couldn't post it here.`,
    );
    return [];
  };
  const drawn = imagePrompt ? describedBy(imagePrompt) : null;
  const fetched = await Promise.all([
    attach("recording", audioRef, (contentType) => ({
      name: `${new Date()
        .toISOString()
        .replace(/[-:T]/g, "")
        .slice(0, 14)}.${audioExtension(contentType, audioRef!)}`,
      description: "Generated audio",
    })),
    attach("clip", videoUrl, (contentType) => ({
      name: `clip.${videoExtension(contentType)}`,
      description: "Video clip",
    })),
    attach("picture", imageUrl, (contentType) => ({
      name: `${drawn?.prefix ?? "image"}.${imageExtension(contentType)}`,
      description: drawn?.description ?? "Generated image",
    })),
  ]);
  const files = fetched.flat();
  if (image) {
    files.unshift({
      attachment: image,
      name: `${drawn?.prefix ?? "lupos"}.png`,
      description: drawn?.description ?? "",
    });
  }
  return { files, notes };
}
