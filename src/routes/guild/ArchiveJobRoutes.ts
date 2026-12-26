// ============================================================
// ArchiveJobRoutes — long archive jobs, started here and polled
// ============================================================

import type { Request, Response } from "express";
import { asyncHandler } from "@rodrigo-barraza/utilities-library/express";

import DiscordWrapper from "#root/wrappers/DiscordWrapper.ts";
import config from "#root/config.ts";

/** Job status tracking interface. */
interface JobStatus {
  id: string;
  type: string;
  status: "running" | "completed" | "failed";
  startedAt: string;
  completedAt?: string;
  result: unknown;
  error: string | null;
  [key: string]: unknown;
}

// ─── Background Job Status Tracker ──────────────────────────────
// Lightweight in-memory map for tracking async job progress.
// Jobs auto-expire after 1 hour to prevent memory leaks.
const _jobStatus = new Map<string, JobStatus>();
let _jobIdCounter = 0;
const JOB_TTL_MS = 60 * 60 * 1000; // 1 hour

function createJob(
  type: string,
  meta: Record<string, unknown> = {},
): JobStatus {
  const id = `${type}-${++_jobIdCounter}`;
  const job: JobStatus = {
    id,
    type,
    status: "running",
    startedAt: new Date().toISOString(),
    ...meta,
    result: null,
    error: null,
  };
  _jobStatus.set(id, job);
  // Auto-expire
  setTimeout(() => _jobStatus.delete(id), JOB_TTL_MS);
  return job;
}

function completeJob(id: string, result: unknown) {
  const job = _jobStatus.get(id);
  if (job) {
    job.status = "completed";
    job.completedAt = new Date().toISOString();
    job.result = result;
  }
}

function failJob(id: string, error: string) {
  const job = _jobStatus.get(id);
  if (job) {
    job.status = "failed";
    job.completedAt = new Date().toISOString();
    job.error = error;
  }
}

// ─── POST /guild/rescrape ───────────────────────────────────────
// Triggers a targeted rescrape of specific channels to refresh
// embed data and other message fields in MongoDB.
// Body: { guildId?, channelIds?: ["..."] (every channel and thread when
// left out), dateLimit?, forceUpdate? }

export const startRescrape = asyncHandler(
  async (req: Request, res: Response) => {
    try {
      const body = req.body ?? {};
      const guildId = body.guildId || config.GUILD_ID_CLOCK_CREW || "";
      const {
        channelIds,
        dateLimit = "2025-01-01",
        forceUpdate = false,
      } = body;

      if (
        channelIds !== undefined &&
        (!Array.isArray(channelIds) ||
          channelIds.length === 0 ||
          !channelIds.every((id: unknown) => typeof id === "string"))
      ) {
        return res.status(400).json({
          error: "channelIds must be a non-empty array of ids when given",
        });
      }
      if (
        typeof dateLimit !== "string" ||
        Number.isNaN(new Date(dateLimit).getTime())
      ) {
        return res.status(400).json({ error: "dateLimit is not a date" });
      }
      if (typeof forceUpdate !== "boolean") {
        return res.status(400).json({ error: "forceUpdate must be a boolean" });
      }
      if (!DiscordWrapper.getClient("lupos")?.guilds.cache.has(guildId)) {
        return res
          .status(404)
          .json({ error: `Lupos is not in guild ${guildId}` });
      }

      const client = DiscordWrapper.getClient("lupos");
      const MongoService = (await import("#root/services/MongoService.ts"))
        .default;
      const DiscordUtilityService = (
        await import("#root/services/DiscordUtilityService.ts")
      ).default;
      const localMongo = MongoService.getClient("local");
      if (!localMongo) {
        return res.status(500).json({ error: "Database not initialized" });
      }

      const job = createJob("rescrape", {
        guildId,
        channelIds,
        dateLimit,
        forceUpdate,
      });

      // Respond immediately with job ID for status polling
      res.json({
        ...job,
        message: `Rescraping ${channelIds ? `${channelIds.length} channel(s)` : "every channel and thread"} in the background${forceUpdate ? " (force update)" : ""}`,
        statusUrl: `/guild/rescrape/status?jobId=${job.id}`,
      });

      // Fire and forget
      DiscordUtilityService.fetchAndSaveAllServerMessages(
        client,
        localMongo,
        guildId,
        { channelIds, dateLimit, autoResume: false, forceUpdate },
      )
        .then((result: unknown) => {
          completeJob(job.id, result);
          console.log(
            `[guild/rescrape] Completed rescrape of ${channelIds ? `${channelIds.length} channel(s)` : "every channel and thread"}`,
          );
        })
        .catch((error: Error) => {
          failJob(job.id, error.message);
          console.error("[guild/rescrape] Error:", error.message);
        });
    } catch (error: unknown) {
      console.error(
        "[guild/rescrape] Error:",
        (error as Error).message,
        (error as Error).stack,
      );
      res.status(500).json({
        error: "Failed to start rescrape",
        detail: (error as Error).message,
      });
    }
  },
);

// ─── GET /guild/rescrape/status ─────────────────────────────────
export function rescrapeStatus(req: Request, res: Response) {
  const { jobId } = req.query;
  if (!jobId) {
    // Return all rescrape jobs
    const jobs = [..._jobStatus.values()].filter(
      (j: JobStatus) => j.type === "rescrape",
    );
    return res.json({ jobs });
  }
  const job = _jobStatus.get(jobId as string);
  if (!job)
    return res.status(404).json({ error: "Job not found (may have expired)" });
  res.json(job);
}

// ─── POST /guild/backfill-media ─────────────────────────────────
// Triggers media archival backfill for messages with expired Discord
// CDN URLs. Downloads fresh media from Discord and stores permanently
// in MinIO, then updates MongoDB documents with the MinIO URLs.
// Body: { guildId?, channelId?, forceRetry? }

export const startMediaBackfill = asyncHandler(
  async (req: Request, res: Response) => {
    try {
      const body = req.body ?? {};
      const guildId = body.guildId || config.GUILD_ID_PRIMARY || "";
      const { channelId, forceRetry = false } = body;

      const client = DiscordWrapper.getClient("lupos");
      const MongoService = (await import("#root/services/MongoService.ts"))
        .default;
      const DiscordUtilityService = (
        await import("#root/services/DiscordUtilityService.ts")
      ).default;
      const localMongo = MongoService.getClient("local");
      if (!localMongo) {
        return res.status(500).json({ error: "Database not initialized" });
      }

      const job = createJob("backfill-media", {
        guildId,
        channelId: channelId || "all",
        forceRetry,
      });

      // Respond immediately with job ID for status polling
      res.json({
        ...job,
        message: `Media backfill started${channelId ? ` for channel ${channelId}` : ""} (forceRetry: ${forceRetry})`,
        statusUrl: `/guild/backfill-media/status?jobId=${job.id}`,
      });

      // Fire and forget
      DiscordUtilityService.backfillMediaArchive(client, localMongo, {
        guildId,
        channelId: channelId || undefined,
        forceRetry,
      })
        .then(
          (result: { processed: number; archived: number; errors: number }) => {
            completeJob(job.id, result);
            console.log(
              `[guild/backfill-media] Completed — processed: ${result.processed}, archived: ${result.archived}, errors: ${result.errors}`,
            );
          },
        )
        .catch((error: Error) => {
          failJob(job.id, error.message);
          console.error("[guild/backfill-media] Error:", error.message);
        });
    } catch (error: unknown) {
      console.error(
        "[guild/backfill-media] Error:",
        (error as Error).message,
        (error as Error).stack,
      );
      res.status(500).json({
        error: "Failed to start media backfill",
        detail: (error as Error).message,
      });
    }
  },
);

// ─── GET /guild/backfill-media/status ───────────────────────────
export function mediaBackfillStatus(req: Request, res: Response) {
  const { jobId } = req.query;
  if (!jobId) {
    // Return all backfill-media jobs
    const jobs = [..._jobStatus.values()].filter(
      (j: JobStatus) => j.type === "backfill-media",
    );
    return res.json({ jobs });
  }
  const job = _jobStatus.get(jobId as string);
  if (!job)
    return res.status(404).json({ error: "Job not found (may have expired)" });
  res.json(job);
}
