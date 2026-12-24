import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import utilities from "#root/utilities.ts";
import MongoService from "#root/services/MongoService.ts";
import { millisecondsUntilMidnight } from "#root/jobs/schedule.ts";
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
  return TemporalHelpers.fromJSDate(targetDate).toPlainDate().toString();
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
const STORE_RETRY_MS = 10 * 60 * 1000;

interface CountdownIconStateDocument {
  _id: string;
  /** Hash of the last countdown icon uploaded to each guild, by guild id. */
  uploadedIcon?: Record<string, string>;
  updatedAt: Date;
}

/**
 * The stored `uploadedIcon`, in memory. It tells the countdown's own badge
 * from an icon the moderators chose. Stored because the bot can restart
 * between the last badge and the target date.
 */
const uploadedIcon = new Map<string, string>();

function stateCollection() {
  return MongoService.getDb("local").collection<CountdownIconStateDocument>(
    "BotState",
  );
}

/** Store the icon a guild wears for the countdown, however long it takes. */
async function storeUploadedIcon(guildId: string, hash: string): Promise<void> {
  // A newer icon went up while this one waited to be stored.
  if (uploadedIcon.get(guildId) !== hash) return;
  try {
    await stateCollection().updateOne(
      { _id: STATE_ID },
      {
        $set: { [`uploadedIcon.${guildId}`]: hash, updatedAt: new Date() },
      },
      { upsert: true },
    );
  } catch (error: unknown) {
    console.error(
      `❌ [CountdownIconJob:${guildId}] Could not store the uploaded icon, trying again:`,
      error,
    );
    setTimeout(
      () => void storeUploadedIcon(guildId, hash),
      STORE_RETRY_MS,
    ).unref();
  }
}

/** Whether the guild still wears the badge the countdown gave it. */
async function wearsCountdownIcon(guild: Guild): Promise<boolean> {
  let hash = uploadedIcon.get(guild.id);
  if (!hash) {
    const state = await stateCollection().findOne({ _id: STATE_ID });
    hash = state?.uploadedIcon?.[guild.id];
  }
  return hash !== undefined && hash === guild.icon;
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
): Promise<boolean> {
  if (!(await wearsCountdownIcon(guild))) {
    consoleLog(
      "=",
      `${logPrefix} 📅 ${targetDateLabel} is past and the server wears an icon of its own — leaving it`,
    );
    return true;
  }

  const baseIconPath = await ensureBaseIconExists(
    jobConfiguration,
    guild,
    logPrefix,
  );
  if (!baseIconPath) {
    consoleLog("!", `${logPrefix} Cannot restore without base icon`);
    return false;
  }

  await guild.setIcon(
    fs.readFileSync(baseIconPath),
    `Countdown: ${targetDateLabel} reached — base icon restored`,
  );

  consoleLog(
    "=",
    `${logPrefix} ✅ Target date ${targetDateLabel} reached — base icon restored`,
  );
  return true;
}

// ─── Core Update ────────────────────────────────────────────────

/**
 * Run one countdown step. Resolves `true` once the target date has
 * been reached and the badge is gone — the scheduler stops there.
 * A failed restore resolves `false` so midnight retries it.
 */
async function updateCountdownIcon(
  jobConfiguration: CountdownIconJobConfiguration,
): Promise<boolean> {
  const { client, guildId, targetDate } = jobConfiguration;
  const logPrefix = `[CountdownIconJob:${guildId}]`;

  try {
    const guild = client.guilds.cache.get(guildId);
    if (!guild) {
      consoleLog("!", `${logPrefix} Guild not found in cache`);
      return false;
    }

    const daysRemaining = calculateDaysUntilTarget(targetDate);
    const targetDateLabel = labelOf(targetDate);

    if (daysRemaining <= 0) {
      return await restoreBaseIcon(
        jobConfiguration,
        guild,
        targetDateLabel,
        logPrefix,
      );
    }

    // Ensure we have the pristine base icon
    const baseIconPath = await ensureBaseIconExists(
      jobConfiguration,
      guild,
      logPrefix,
    );
    if (!baseIconPath) {
      consoleLog("!", `${logPrefix} Cannot proceed without base icon`);
      return false;
    }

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
    const { icon } = await guild.setIcon(
      overlaidBuffer,
      `Countdown: ${daysRemaining} days until ${targetDateLabel}`,
    );
    if (icon) {
      uploadedIcon.set(guildId, icon);
      await storeUploadedIcon(guildId, icon);
    }

    consoleLog(
      "=",
      `${logPrefix} ✅ Guild icon updated → ${daysRemaining} days remaining`,
    );
  } catch (error: unknown) {
    consoleLog("!", `${logPrefix} Error: ${(error as Error).message}`);
    console.error(error);
  }
  return false;
}

// ─── Scheduler ──────────────────────────────────────────────────

/**
 * Run the job at the next midnight, and every one after it until the
 * countdown is finished. Returns the way to call that off.
 */
function scheduleMidnightUpdates(
  jobConfiguration: CountdownIconJobConfiguration,
): () => void {
  const delayMs = millisecondsUntilMidnight();
  const hoursUntilMidnight = (delayMs / (1000 * 60 * 60)).toFixed(1);

  consoleLog(
    "=",
    `[CountdownIconJob:${jobConfiguration.guildId}] ⏰ Next update in ${hoursUntilMidnight}h (midnight)`,
  );

  const timer = setTimeout(
    () => runUntilFinished(jobConfiguration),
    delayMs,
  );
  return () => clearTimeout(timer);
}

/**
 * Runs wait for each other: an upload still going at midnight would
 * otherwise put the old day's badge over the new day's icon.
 */
let lastRun: Promise<void> = Promise.resolve();

/** The next midnight is armed before this run, so no run can end the job. */
function runUntilFinished(
  jobConfiguration: CountdownIconJobConfiguration,
): void {
  const cancelNextRun = scheduleMidnightUpdates(jobConfiguration);
  lastRun = lastRun.then(async () => {
    if (await updateCountdownIcon(jobConfiguration)) cancelNextRun();
  });
}

const CountdownIconJob = {
  startJob(jobConfiguration: CountdownIconJobConfiguration) {
    const targetDateLabel = labelOf(jobConfiguration.targetDate);

    consoleLog(
      "=",
      `[CountdownIconJob:${jobConfiguration.guildId}] 📅 Starting countdown to ${targetDateLabel}`,
    );

    // Execute immediately on startup, then at every midnight until the
    // target date has been reached and the base icon restored
    runUntilFinished(jobConfiguration);
  },
};

export default CountdownIconJob;
export { updateCountdownIcon, BASE_ICON_DIR };
export type { CountdownIconJobConfiguration };
