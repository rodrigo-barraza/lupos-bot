import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import utilities from "#root/utilities.ts";
import MongoService from "#root/services/MongoService.ts";
import { isRefusal } from "#root/services/discord/errors.ts";
import { runNowAndEveryMidnight } from "#root/jobs/schedule.ts";
import TemporalHelpers from "#root/utilities/TemporalHelpers.ts";
import {
  overlayCountdownNumber,
  calculateDaysUntilTarget,
} from "#root/utilities/CountdownIconOverlay.ts";
import type { Client, Guild } from "discord.js";

const { consoleLog } = utilities;

const BASE_ICON_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../images/countdown",
);

interface CountdownIconJobConfiguration {
  client: Client;
  guildId: string;
  targetDate: Date;
  /** Pristine (overlay-free) base icon filename inside images/countdown/ */
  baseIconFilename: string;
  /** Pinned URL to auto-download the pristine base icon if missing locally */
  baseIconFallbackUrl?: string;
}

// ─── Helpers ────────────────────────────────────────────────────

/** The target date as YYYY-MM-DD, in the timezone the days are counted in. */
function labelOf(targetDate: Date): string {
  return TemporalHelpers.format(
    TemporalHelpers.fromJSDate(targetDate),
    "yyyy-MM-dd",
  );
}

async function downloadToFile(
  url: string,
  destinationPath: string,
  logPrefix: string,
): Promise<string | null> {
  try {
    if (!fs.existsSync(BASE_ICON_DIR)) {
      fs.mkdirSync(BASE_ICON_DIR, { recursive: true });
    }

    const response = await fetch(url);
    if (!response.ok) {
      consoleLog(
        "!",
        `${logPrefix} Failed to download base icon: HTTP ${response.status}`,
      );
      return null;
    }

    const imageBuffer = Buffer.from(await response.arrayBuffer());
    fs.writeFileSync(destinationPath, imageBuffer);
    consoleLog(
      "=",
      `${logPrefix} ✅ Base icon downloaded (${(imageBuffer.length / 1024).toFixed(0)} KB)`,
    );
    return destinationPath;
  } catch (error: unknown) {
    consoleLog("!", `${logPrefix} Download error: ${(error as Error).message}`);
    return null;
  }
}

/**
 * Ensure the pristine base icon exists locally. Downloads from the
 * pinned fallback URL if configured, otherwise falls back to the
 * guild's current Discord icon (only safe before the first overlay
 * has been applied — the local cache prevents compounding badges).
 */
async function ensureBaseIconExists(
  { baseIconFilename, baseIconFallbackUrl }: CountdownIconJobConfiguration,
  guild: Guild,
  logPrefix: string,
): Promise<string | null> {
  const baseIconPath = path.join(BASE_ICON_DIR, baseIconFilename);

  if (fs.existsSync(baseIconPath)) {
    return baseIconPath;
  }

  consoleLog(
    "=",
    `${logPrefix} Base icon ${baseIconFilename} not found locally — downloading…`,
  );

  const downloadUrl =
    baseIconFallbackUrl ??
    guild.iconURL({ size: 512, forceStatic: false }) ??
    undefined;

  if (!downloadUrl) {
    consoleLog(
      "!",
      `${logPrefix} No fallback URL and guild has no icon — cannot build base`,
    );
    return null;
  }

  return downloadToFile(downloadUrl, baseIconPath, logPrefix);
}

function detectImageExtension(imageBuffer: Buffer): string {
  if (imageBuffer.subarray(0, 3).toString("ascii") === "GIF") return "gif";
  if (imageBuffer.subarray(1, 4).toString("ascii") === "PNG") return "png";
  if (imageBuffer.subarray(8, 12).toString("ascii") === "WEBP") return "webp";
  if (imageBuffer[0] === 0xff && imageBuffer[1] === 0xd8) return "jpg";
  return "png";
}

const STATE_ID = "countdownIcon";
const RECORD_RETRY_MS = 10 * 60 * 1000;

/**
 * What tells the countdown's own badge from an icon the moderators chose.
 * In the database, because the bot can restart between the last badge and
 * the target date.
 */
interface CountdownIconStateDocument {
  _id: string;
  /** Hash of the last badge uploaded to each guild, by guild id. */
  uploadedIcon?: Record<string, string>;
  /**
   * The icon a guild wore when a badge upload began, by guild id. There for
   * as long as it is not recorded what became of that upload.
   */
  uploading?: Record<string, string | null>;
  updatedAt: Date;
}

/** Hashes of badges uploaded but not recorded yet, by guild id. */
const unrecordedIcon = new Map<string, string>();

function stateCollection() {
  return MongoService.getDb("local").collection<CountdownIconStateDocument>(
    "BotState",
  );
}

/** Note that a badge is about to go up, and over which icon. */
async function openUpload(guild: Guild): Promise<void> {
  await stateCollection().updateOne(
    { _id: STATE_ID },
    { $set: { [`uploading.${guild.id}`]: guild.icon, updatedAt: new Date() } },
    { upsert: true },
  );
}

/**
 * The hash of the last badge the guild got, if any. First records what
 * became of an upload cut short: a guild whose icon changed since it began
 * got the badge.
 */
async function settleUpload(guild: Guild): Promise<string | undefined> {
  const state = await stateCollection().findOne({ _id: STATE_ID });
  const recorded = state?.uploadedIcon?.[guild.id];
  const iconBefore = state?.uploading?.[guild.id];
  if (iconBefore === undefined) return recorded;

  const arrived = guild.icon !== iconBefore ? guild.icon : null;
  const badge = unrecordedIcon.get(guild.id) ?? arrived ?? recorded;
  await stateCollection().updateOne(
    { _id: STATE_ID },
    {
      $set: {
        ...(badge ? { [`uploadedIcon.${guild.id}`]: badge } : {}),
        updatedAt: new Date(),
      },
      $unset: { [`uploading.${guild.id}`]: "" },
    },
  );
  unrecordedIcon.delete(guild.id);
  return badge;
}

/** Record the badge that just went up, however long it takes. */
async function recordUpload(guild: Guild): Promise<void> {
  // The next run may have recorded it while this one waited to try again.
  if (!unrecordedIcon.has(guild.id)) return;
  try {
    await settleUpload(guild);
  } catch (error: unknown) {
    console.error(
      `❌ [CountdownIconJob:${guild.id}] Could not record the uploaded icon, trying again:`,
      error,
    );
    setTimeout(() => void recordUpload(guild), RECORD_RETRY_MS).unref();
  }
}

/** Make this picture the guild's icon, on record as the countdown's. */
async function uploadBadge(
  guild: Guild,
  picture: Buffer,
  reason: string,
): Promise<void> {
  await settleUpload(guild);
  await openUpload(guild);
  try {
    const { icon } = await guild.setIcon(picture, reason);
    if (icon) unrecordedIcon.set(guild.id, icon);
  } catch (error: unknown) {
    // Nothing went up, so an icon that appears from here on is no badge.
    if (isRefusal(error)) await settleUpload(guild);
    throw error;
  }
  await recordUpload(guild);
}

/**
 * The target date is here: put the pristine base icon back.
 *
 * The last midnight run BEFORE the date uploads a "1" badge, and Discord
 * keeps whatever was uploaded last — so reaching zero has to be an
 * upload of its own, not a no-op, or the guild wears "1" forever. Any
 * other icon was put there by someone since, this restore included, and
 * stays.
 */
async function restoreBaseIcon(
  jobConfiguration: CountdownIconJobConfiguration,
  guild: Guild,
  targetDateLabel: string,
  logPrefix: string,
): Promise<void> {
  const badge = await settleUpload(guild);
  if (!badge || badge !== guild.icon) {
    consoleLog(
      "=",
      `${logPrefix} 📅 ${targetDateLabel} is past and the server wears an icon of its own — leaving it`,
    );
    return;
  }

  const baseIconPath = await ensureBaseIconExists(
    jobConfiguration,
    guild,
    logPrefix,
  );
  if (!baseIconPath) throw new Error("Cannot restore without base icon");

  await guild.setIcon(
    fs.readFileSync(baseIconPath),
    `Countdown: ${targetDateLabel} reached — base icon restored`,
  );

  consoleLog(
    "=",
    `${logPrefix} ✅ Target date ${targetDateLabel} reached — base icon restored`,
  );
}

// ─── Core Update ────────────────────────────────────────────────

/**
 * Run one countdown step: a badge with the days left, or the base icon once
 * the target date has been reached. Throws when it could not be done, so
 * the schedule tries again.
 */
async function updateCountdownIcon(
  jobConfiguration: CountdownIconJobConfiguration,
): Promise<void> {
  const { client, guildId, targetDate } = jobConfiguration;
  const logPrefix = `[CountdownIconJob:${guildId}]`;

  const guild = client.guilds.cache.get(guildId);
  if (!guild) throw new Error("Guild not found in cache");

  const daysRemaining = calculateDaysUntilTarget(targetDate);
  const targetDateLabel = labelOf(targetDate);

  if (daysRemaining <= 0) {
    await restoreBaseIcon(jobConfiguration, guild, targetDateLabel, logPrefix);
    return;
  }

  // Ensure we have the pristine base icon
  const baseIconPath = await ensureBaseIconExists(
    jobConfiguration,
    guild,
    logPrefix,
  );
  if (!baseIconPath) throw new Error("Cannot proceed without base icon");

  const baseIconBuffer = fs.readFileSync(baseIconPath);

  consoleLog(
    "=",
    `${logPrefix} 📅 ${daysRemaining} days until ${targetDateLabel} — generating overlay…`,
  );

  // Composite the countdown number onto the pristine base
  const overlaidBuffer = await overlayCountdownNumber({
    sourceImageBuffer: baseIconBuffer,
    countdownNumber: daysRemaining,
  });

  // Save a copy for debugging / history (output format mirrors the
  // base icon's format — sniff magic bytes for the right extension)
  const overlaidExtension = detectImageExtension(overlaidBuffer);
  const generatedPath = path.join(
    BASE_ICON_DIR,
    `countdown-${guildId}-${daysRemaining}.${overlaidExtension}`,
  );
  fs.writeFileSync(generatedPath, overlaidBuffer);

  // Update the Discord guild icon
  await uploadBadge(
    guild,
    overlaidBuffer,
    `Countdown: ${daysRemaining} days until ${targetDateLabel}`,
  );

  consoleLog(
    "=",
    `${logPrefix} ✅ Guild icon updated → ${daysRemaining} days remaining`,
  );
}

// ─── Scheduler ──────────────────────────────────────────────────

const CountdownIconJob = {
  startJob(jobConfiguration: CountdownIconJobConfiguration) {
    const targetDateLabel = labelOf(jobConfiguration.targetDate);
    const jobName = `CountdownIconJob:${jobConfiguration.guildId}`;

    consoleLog("=", `[${jobName}] 📅 Starting countdown to ${targetDateLabel}`);

    // Once the base icon is back, a run finds no badge and does nothing.
    runNowAndEveryMidnight(jobName, () =>
      updateCountdownIcon(jobConfiguration),
    );
  },
};

export default CountdownIconJob;
export { updateCountdownIcon, BASE_ICON_DIR };
export type { CountdownIconJobConfiguration };
