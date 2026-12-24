// ============================================================
// MediaArchivalService — Content-Addressable Storage (CAS)
// ============================================================
// Archives Discord message media (attachments, stickers, embeds,
// Tenor GIFs) to MinIO using SHA-256 content hashing for dedup.
//
// Identical files are stored exactly once regardless of how many
// messages reference them. Each message document gains a
// `mediaArchive` map: { originalUrl → archiveRef }.
// ============================================================

import type { Message } from "discord.js";
import crypto from "crypto";
import { guardedFetch, readCapped } from "#root/utilities/GuardedFetch.ts";
import { inferExtension } from "#root/utilities/MediaExtensions.ts";
import { isDuplicateKeyError } from "#root/utilities/MongoErrors.ts";
import { WEB_ADDRESS } from "#root/utilities/strings.ts";
import MinioWrapper from "#root/wrappers/MinioWrapper.ts";
import ScraperService from "#root/services/ScraperService.ts";
import utilities from "#root/utilities.ts";
import MongoService from "#root/services/MongoService.ts";
import { ensureMediaHashIndex } from "#root/services/discord/DatabaseIndexes.ts";

// ─── Types ──────────────────────────────────────────────────────

interface ArchiveRef {
  hash: string;
  minioKey: string;
  publicUrl: string;
  contentType: string;
  size: number;
}

interface ArchiveDocument extends ArchivedMediaHolder {
  messageSnapshots?: (ArchivedMediaHolder | undefined)[];
  [key: string]: unknown;
}

// ─── Constants ──────────────────────────────────────────────────
const COLLECTION_NAME = "MediaHashes";
const MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024; // 25MB
const FETCH_TIMEOUT_MS = 30_000;
const CONCURRENCY_LIMIT = 3;

// ─── In-memory hash cache ───────────────────────────────────────
// Prevents redundant MongoDB lookups within the same process lifetime.
// Maps hash → archiveRef. Safe because hashes are immutable (CAS).
const hashCache = new Map<string, ArchiveRef>();

/** What carries archivable media: a message or a forwarded snapshot. */
interface MediaHolder {
  attachments?: { values(): Iterable<{ url?: string | null }>; size: number };
  stickers?: { values(): Iterable<{ url?: string | null }>; size: number };
  embeds?: readonly {
    image?: { url?: string; proxyURL?: string } | null;
    thumbnail?: { url?: string; proxyURL?: string } | null;
    video?: { proxyURL?: string } | null;
  }[];
}

function mediaUrlsOf(holder: MediaHolder): string[] {
  const urls: string[] = [];
  for (const attachment of holder.attachments?.values() ?? []) {
    if (attachment.url) urls.push(attachment.url);
  }
  for (const sticker of holder.stickers?.values() ?? []) {
    if (sticker.url) urls.push(sticker.url);
  }
  for (const embed of holder.embeds ?? []) {
    for (const url of [
      embed.image?.url,
      embed.image?.proxyURL,
      embed.thumbnail?.url,
      embed.thumbnail?.proxyURL,
      // Video proxy URLs are often playable media
      embed.video?.proxyURL,
    ]) {
      if (url) urls.push(url);
    }
  }
  return urls;
}

/** The archived document's media fields, a message's or a snapshot's. */
interface ArchivedMediaHolder {
  attachments?: ({ url?: string; proxyURL?: string } | undefined)[];
  stickers?: ({ url?: string } | undefined)[];
  embeds?: {
    image?: { url?: string; proxyURL?: string } | null;
    thumbnail?: { url?: string; proxyURL?: string } | null;
    video?: { proxyURL?: string } | null;
  }[];
}

/** Discord signs the address of a file anew each time it hands it out. */
function withoutSignature(url: string): string {
  const isDiscordFile =
    /^https:\/\/(cdn\.discordapp\.com|media\.discordapp\.net)\//.test(url);
  return isDiscordFile ? url.split("?")[0] : url;
}

function rewriteHolderUrls(
  holder: ArchivedMediaHolder,
  rewrite: (url: string) => string,
) {
  for (const att of holder.attachments ?? []) {
    if (att?.url) att.url = rewrite(att.url);
    if (att?.proxyURL) att.proxyURL = rewrite(att.proxyURL);
  }
  for (const sticker of holder.stickers ?? []) {
    if (sticker?.url) sticker.url = rewrite(sticker.url);
  }
  for (const embed of holder.embeds ?? []) {
    if (embed.image?.url) embed.image.url = rewrite(embed.image.url);
    if (embed.image?.proxyURL)
      embed.image.proxyURL = rewrite(embed.image.proxyURL);
    if (embed.thumbnail?.url)
      embed.thumbnail.url = rewrite(embed.thumbnail.url);
    if (embed.thumbnail?.proxyURL)
      embed.thumbnail.proxyURL = rewrite(embed.thumbnail.proxyURL);
    if (embed.video?.proxyURL)
      embed.video.proxyURL = rewrite(embed.video.proxyURL);
  }
}

const MediaArchivalService = {
  /**
   * Whether media archival is available (MinIO connected).

   */
  isAvailable() {
    return MinioWrapper.isAvailable();
  },

  /**
   * Get or create the MediaHashes collection reference.

   */
  _getCollection() {
    try {
      const db = MongoService.getDb("local");
      return db.collection(COLLECTION_NAME);
    } catch {
      return null;
    }
  },

  /**
   * Ensure the MediaHashes collection has required indexes.
   * Called once at boot, after Mongo is connected.
   */
  async ensureIndexes() {
    const collection = this._getCollection();
    if (collection) await ensureMediaHashIndex(collection);
  },

  /**
   * Look up an existing archive ref by SHA-256 hash.
   * Checks in-memory cache first, then MongoDB.


   */
  async _findByHash(hash: string): Promise<ArchiveRef | null> {
    // In-memory cache hit
    if (hashCache.has(hash)) return hashCache.get(hash)!;

    // MongoDB lookup
    const collection = this._getCollection();
    if (!collection) return null;

    const document = await collection.findOne({ hash });
    if (document) {
      const ref: ArchiveRef = {
        hash: document.hash as string,
        minioKey: document.minioKey as string,
        publicUrl: document.publicUrl as string,
        contentType: document.contentType as string,
        size: document.size as number,
      };
      hashCache.set(hash, ref);
      return ref;
    }
    return null;
  },

  /**
   * Register a new hash → MinIO mapping in MongoDB.


   */
  async _registerHash(archiveRef: ArchiveRef, originalUrl: string) {
    const collection = this._getCollection();
    if (!collection) return;

    try {
      await collection.updateOne(
        { hash: archiveRef.hash },
        {
          $setOnInsert: {
            hash: archiveRef.hash,
            minioKey: archiveRef.minioKey,
            publicUrl: archiveRef.publicUrl,
            contentType: archiveRef.contentType,
            size: archiveRef.size,
            archivedAt: new Date(),
          },
          $addToSet: { originalUrls: originalUrl },
        },
        { upsert: true },
      );
      hashCache.set(archiveRef.hash, archiveRef);
    } catch (error: unknown) {
      // Duplicate key is fine — another concurrent write won
      if (!isDuplicateKeyError(error)) {
        console.error(
          `📦 MediaArchivalService: register error: ${(error as Error).message}`,
        );
      }
    }
  },

  /**
   * Download a URL, hash it, and store in MinIO if unique.
   * Returns the archive reference object (same shape for new or existing).
   */
  async archiveFromUrl(url: string): Promise<ArchiveRef | null> {
    if (!MinioWrapper.isAvailable() || !url) return null;

    try {
      // ── 1. Fetch the resource ──────────────────────────────────
      const response = await guardedFetch(url, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        console.warn(`📦 Archive fetch failed (${response.status}): ${url}`);
        return null;
      }

      const contentType =
        response.headers.get("content-type") || "application/octet-stream";

      // ── 2. Read buffer ─────────────────────────────────────────
      // Past the size limit this throws, and the file is skipped below.
      const buffer = await readCapped(response, MAX_FILE_SIZE_BYTES);

      // Skip empty responses
      if (buffer.length === 0) return null;

      // ── 3. SHA-256 hash ────────────────────────────────────────
      const hash = crypto.createHash("sha256").update(buffer).digest("hex");
      const ext = inferExtension(contentType, url);
      const minioKey = `media/${hash}.${ext}`;

      // ── 4. Check if already archived (CAS dedup) ──────────────
      const existing = await this._findByHash(hash);
      if (existing) {
        // Dedup hit — just register this URL as another source
        await this._registerHash(existing, url);
        return existing;
      }

      // ── 5. Upload to MinIO ─────────────────────────────────────
      await MinioWrapper.upload(minioKey, buffer, contentType);
      const publicUrl = MinioWrapper.getPublicUrl(minioKey);

      const archiveRef: ArchiveRef = {
        hash,
        minioKey,
        publicUrl: publicUrl || "",
        contentType,
        size: buffer.length,
      };

      // ── 6. Register in MongoDB ─────────────────────────────────
      await this._registerHash(archiveRef, url);

      return archiveRef;
    } catch (error: unknown) {
      // Non-fatal — don't let archival failures break message processing
      console.warn(`📦 Archive error for ${url}: ${(error as Error).message}`);
      return null;
    }
  },

  /**
   * Archive all media from a Discord.js message object.
   * Processes: attachments, stickers, embed images/thumbnails/videos, Tenor GIFs.
   */
  async archiveMessageMedia(
    message: Message,
  ): Promise<Record<string, ArchiveRef>> {
    if (!MinioWrapper.isAvailable()) return {};

    // ── Collect all archivable URLs ────────────────────────────────
    const urlsToArchive = new Set<string>();

    // Attachments, stickers and embed media, the message's and each
    // forwarded snapshot's.
    for (const holder of [
      message,
      ...(message.messageSnapshots?.values() ?? []),
    ]) {
      for (const url of mediaUrlsOf(holder)) urlsToArchive.add(url);
    }

    // Tenor GIFs in message content
    if (message.content) {
      const tenorUrls = message.content.match(
        /https:\/\/tenor\.com\/view\/\S+/g,
      );
      if (tenorUrls) {
        for (const tenorUrl of tenorUrls) {
          try {
            const tenorImage = await ScraperService.scrapeTenor(tenorUrl);
            if (tenorImage?.image) urlsToArchive.add(tenorImage.image);
          } catch (error: unknown) {
            console.warn(`📦 Tenor scrape failed: ${(error as Error).message}`);
          }
        }
      }

      // Direct image URLs in content
      const contentUrls = message.content.match(new RegExp(WEB_ADDRESS, "g"));
      if (contentUrls) {
        for (let contentUrl of contentUrls) {
          // Strip the punctuation and Markdown of the sentence around it
          contentUrl = contentUrl.replace(/[}\].,;:!?*|]+$/, "");
          if (contentUrl.includes("tenor.com/view/")) continue; // Already handled
          try {
            const isImage = await utilities.isImageUrl(contentUrl);
            if (isImage) urlsToArchive.add(contentUrl);
          } catch {
            /* skip non-images */
          }
        }
      }
    }

    if (urlsToArchive.size === 0) return {};

    // ── Archive with concurrency limiter ───────────────────────────
    const results: Record<string, ArchiveRef> = {};
    const urls = [...urlsToArchive];

    // Process in chunks of CONCURRENCY_LIMIT
    for (let i = 0; i < urls.length; i += CONCURRENCY_LIMIT) {
      const chunk = urls.slice(i, i + CONCURRENCY_LIMIT);
      const chunkResults = await Promise.allSettled(
        chunk.map(async (url: string) => {
          const ref = await this.archiveFromUrl(url);
          if (ref) results[url] = ref;
        }),
      );

      // Log any unexpected rejections
      for (const result of chunkResults) {
        if (result.status === "rejected") {
          console.warn(`📦 Archive chunk error: ${result.reason?.message}`);
        }
      }
    }

    return results;
  },

  /**
   * Rewrite ephemeral Discord CDN URLs in a transformed message document
   * with permanent MinIO public URLs from the archive map.
   *
   * Mutates the document in-place. Only rewrites URLs of files that were
   * successfully archived (present in archiveMap).
   */
  rewriteDocumentUrls(
    document: ArchiveDocument,
    archiveMap: Record<string, ArchiveRef>,
  ) {
    if (!archiveMap || Object.keys(archiveMap).length === 0) return;

    const publicUrls = new Map(
      Object.entries(archiveMap)
        .filter(([, ref]) => ref?.publicUrl)
        .map(([url, ref]) => [withoutSignature(url), ref.publicUrl]),
    );
    const rewrite = (url: string) =>
      publicUrls.get(withoutSignature(url)) ?? url;

    for (const holder of [document, ...(document.messageSnapshots ?? [])]) {
      if (holder) rewriteHolderUrls(holder, rewrite);
    }
  },
};

export default MediaArchivalService;
