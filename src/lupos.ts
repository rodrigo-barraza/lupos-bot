"use strict";

// Environment setup
process.env.NODE_NO_WARNINGS = "stream/web";

import config, { validateConfig } from "./config.ts";
import { createCorsMiddleware } from "./middleware/corsAllowlist.ts";
import { createApiAuthMiddleware } from "./middleware/apiAuth.ts";
import DiscordService from "./services/DiscordService.ts";
import LogFormatter from "./formatters/LogFormatter.ts";
import MinioWrapper from "./wrappers/MinioWrapper.ts";
import MediaArchivalService from "./services/MediaArchivalService.ts";
import DiscordWrapper from "./wrappers/DiscordWrapper.ts";
import HeartbeatService from "./services/HeartbeatService.ts";
import MongoService from "./services/MongoService.ts";
import { shutDown } from "./services/GracefulShutdown.ts";
import AvatarSyncService from "./services/AvatarSyncService.ts";
import CommandSyncService from "./services/CommandSyncService.ts";

import type { Request, Response } from "express";
import { Events } from "discord.js";
import express from "express";
const app = express();
import services from "./services/services.ts";

// ─── Config Validation (fail fast, before anything else) ────────
try {
  validateConfig();
} catch (error: unknown) {
  console.error(`❌ [lupos] ${(error as Error).message}`);
  process.exit(1);
}

// Parse command line arguments
let httpServer: import("node:http").Server | null = null;

const args = process.argv.slice(2);
const mode = args.find((arg: string) => arg.startsWith("mode="))?.split("=")[1];
const channelIdsArg = args
  .find((arg: string) => arg.startsWith("channels="))
  ?.split("=")[1];
const channelIds = channelIdsArg
  ? channelIdsArg.split(",").filter(Boolean)
  : null;
const guildIdsArg = args
  .find((arg: string) => arg.startsWith("guilds="))
  ?.split("=")[1];
const guildIds = guildIdsArg ? guildIdsArg.split(",").filter(Boolean) : null;
const dateLimit =
  args.find((arg: string) => arg.startsWith("dateLimit="))?.split("=")[1] ||
  null;
// Explicit confirmation flag for destructive modes (e.g. purge:youngAccounts).
// Only the literal "confirm=true" counts — anything else stays dry-run.
const confirm =
  args.find((arg: string) => arg.startsWith("confirm="))?.split("=")[1] ===
  "true";
// sweep:forbiddenCombo — defaults to "the combo is their ENTIRE role set".
// Only the literal "onlyTheseRoles=false" widens it to members who also
// hold other roles.
const onlyTheseRoles =
  args
    .find((arg: string) => arg.startsWith("onlyTheseRoles="))
    ?.split("=")[1] !== "false";

/**
 * What could not start must not stay up half-alive: Docker starts the live
 * bot again, and whoever started a one-off mode sees that it failed.
 */
function onStartFailed(error: unknown) {
  console.error(
    `❌ [lupos] Initialization failed for mode "${mode ?? "default"}":`,
    error,
  );
  void shutDown("Failed start", 1, httpServer);
}

/**
 * How long a one-off mode may take to reach the database and Discord: long
 * enough for a hiccup, short enough for whoever waits for its exit code. An
 * attempt that hangs never fails by itself.
 */
const TASK_START_LIMIT_MS = 2 * 60_000;

/** What can only run once the mode has connected to Mongo. */
function onStarted() {
  const mongo = MongoService.getClient("local");
  if (!mongo) return;
  HeartbeatService.watchDatabase(mongo);
  if (MinioWrapper.isAvailable()) void MediaArchivalService.ensureIndexes();
}

/**
 * Slash-command registration (hash-guarded, per guild): a deploy is
 * complete without a separate deploy-commands run. It gives up after a few
 * minutes without a ready client, so it starts when there is one, however
 * long the login takes.
 */
function syncCommandsWhenReady() {
  if (mode) return;
  const client = DiscordWrapper.getClient("lupos");
  client.once(Events.ClientReady, () => CommandSyncService.startCommandSync());
}

function health(_request: Request, response: Response) {
  const { httpStatus, body } = HeartbeatService.buildHealthReport();
  response.status(httpStatus).json({
    name: "Lupos",
    uptime: process.uptime(),
    mode: mode || "default",
    minioAvailable: MinioWrapper.isAvailable(),
    ...body,
  });
}

async function main() {
  try {
    console.log(...LogFormatter.luposInitializing());

    // ─── MinIO initialization (optional — graceful degradation) ───
    if (
      config.MINIO_ENDPOINT &&
      config.MINIO_ACCESS_KEY &&
      config.MINIO_SECRET_KEY &&
      config.MINIO_BUCKET_NAME
    ) {
      await MinioWrapper.init(
        config.MINIO_ENDPOINT,
        config.MINIO_ACCESS_KEY,
        config.MINIO_SECRET_KEY,
        config.MINIO_BUCKET_NAME,
      );
    } else {
      console.log("📦 MinIO not configured — media archival disabled");
    }

    const deadline = setTimeout(
      () => onStartFailed(new Error("Not connected in time")),
      TASK_START_LIMIT_MS,
    );
    // Mode initializers run concurrently with the API server below (some run
    // for hours and are monitored via the status routes), but their rejections
    // must be contained — an escaped rejection would kill the process.
    const runMode = async () => {
      if (mode === "clone:messages") {
        await DiscordService.cloneMessages();
      } else if (mode === "rescrape:channels") {
        await DiscordService.rescrapeChannels({
          channelIds,
          guildIds,
          dateLimit,
        });
      } else if (mode === "delete:duplicates") {
        await DiscordService.deleteDuplicateMessages();
      } else if (mode === "delete:newAccounts") {
        await DiscordService.deleteNewAccounts();
      } else if (mode === "purge:youngAccounts") {
        await DiscordService.purgeYoungAccounts({ confirm });
      } else if (mode === "sweep:forbiddenCombo") {
        await DiscordService.sweepForbiddenCombo({ confirm, onlyTheseRoles });
      } else if (mode === "reports") {
        await DiscordService.initializeBotLuposReports();
      } else {
        // The live bot waits for as long as an outage lasts.
        clearTimeout(deadline);
        await DiscordService.initializeBotLupos();
        syncCommandsWhenReady();
      }
    };
    runMode()
      .finally(() => clearTimeout(deadline))
      .then(onStarted, onStartFailed);

    // API SERVER
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    // CORS — allowlist when ALLOWED_ORIGINS is set, legacy reflect-any
    // behavior (with a warning) when it is not.
    app.use(createCorsMiddleware(config.ALLOWED_ORIGINS));
    // API auth — mutating endpoints require x-api-key when
    // API_SHARED_SECRET is set; no-op (with a warning) when it is not.
    app.use(createApiAuthMiddleware(config.API_SHARED_SECRET));
    app.get("/health", health);
    app.use("/", services());
    httpServer = app.listen(Number(config.SERVER_PORT), "0.0.0.0", () => {
      console.log(`Server listening on 0.0.0.0:${config.SERVER_PORT}`);
    });
    // Dead-man's-switch heartbeat — no-op unless HEARTBEAT_URL is set
    HeartbeatService.startHeartbeat();
    // Mood-portrait → Discord profile avatar sync; only the live bot
    // should touch the account avatar, not maintenance modes.
    if (!mode) {
      AvatarSyncService.startAvatarSync();
    }
  } catch (error: unknown) {
    onStartFailed(error);
  }
}

main();

// ─── Graceful Shutdown ──────────────────────────────────────────
// Prevents data loss during Docker SIGTERM / redeployments.
// A rescrape ends by itself: one that is stopped is not complete.
const stoppedExitCode = mode === "rescrape:channels" ? 1 : 0;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(
    signal,
    () => void shutDown(`${signal} received`, stoppedExitCode, httpServer),
  );
}

// ─── Global Safety Nets ─────────────────────────────────────────
// Event handlers contain their own errors (see runEventHandler), but any
// rejection that still escapes must not silently kill the process.
process.on("unhandledRejection", (reason) => {
  console.error("❌ [lupos] Unhandled promise rejection:", reason);
});
process.on("uncaughtException", (error) => {
  console.error("❌ [lupos] Uncaught exception — shutting down:", error);
  void shutDown("Uncaught exception", 1, httpServer);
});
