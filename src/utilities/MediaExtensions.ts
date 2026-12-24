// ============================================================
// MediaExtensions — what to call a file by its content type
// ============================================================

/** MIME type → file extension for common media types. */
const MIME_TO_EXT: Partial<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/apng": "apng",
  "image/avif": "avif",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/wave": "wav",
  "audio/x-wav": "wav",
  "audio/webm": "webm",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/flac": "flac",
  "application/pdf": "pdf",
};

/**
 * The extension of a file served as `contentType` from `url`: a file store
 * often answers application/octet-stream, and then the link's own path
 * knows. "bin" when neither tells.
 */
export function inferExtension(
  contentType: string | null,
  url: string,
): string {
  // Strip parameters (e.g. "image/png; charset=utf-8" → "image/png")
  const mimeBase = contentType?.split(";")[0].trim().toLowerCase() ?? "";
  const named = MIME_TO_EXT[mimeBase];
  if (named) return named;
  try {
    const own = new URL(url).pathname.split(".").pop()?.toLowerCase();
    if (own && own.length <= 5 && /^[a-z0-9]+$/.test(own)) return own;
  } catch {
    // Not a link: nothing more to read a name from.
  }
  return "bin";
}
