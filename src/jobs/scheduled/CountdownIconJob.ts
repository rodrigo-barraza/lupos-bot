import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import utilities from "#root/utilities.ts";
import MongoService from "#root/services/MongoService.ts";
import { runNowAndEveryMidnight } from "#root/jobs/schedule.ts";
import TemporalHelpers from "#root/utilities/TemporalHelpers.ts";
import {
  overlayCountdownNumber,
  calculateDaysUntilTarget,
} from "#root/utilities/CountdownIconOverlay.ts";
import {
  fingerprintOf,
  isSamePicture,
} from "#root/utilities/ImageFingerprint.ts";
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

async function downloadImage(url: string): Promise<Buffer> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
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

    const imageBuffer = await downloadImage(url);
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

/** One day of a countdown: this many days before this date. */
interface CountdownDay {
  targetDate: string;
  daysLeft: number;
}

/** The last day done: its badge went up, or a moderator's icon took its place. */
interface CountdownBadge extends CountdownDay {
  /** The hash of the last icon that was a badge. */
  icon: string | null;
}

interface BadgeUpload extends CountdownDay {
  /** The hash of the icon the guild wore when the upload began. */
  iconBefore: string | null;
  fingerprint: string;
}

/**
 * What tells the countdown's own badge from an icon the moderators chose,
 * by guild id. In the database, because the bot can restart between the
 * last badge and the target date.
 */
interface CountdownIconStateDocument {
  _id: string;
  badges?: Record<string, CountdownBadge>;
  /** Uploads begun; still there when it is not known what became of one. */
  uploads?: Record<string, BadgeUpload>;
  updatedAt: Date;
}

function stateCollection() {
  return MongoService.getDb("local").collection<CountdownIconStateDocument>(
    "BotState",
  );
}

/** Note that a badge is about to go up, and over which icon. */
async function openUpload(guild: Guild, upload: BadgeUpload): Promise<void> {
  await stateCollection().updateOne(
    { _id: STATE_ID },
    { $set: { [`uploads.${guild.id}`]: upload, updatedAt: new Date() } },
    { upsert: true },
  );
}

async function closeUpload(guild: Guild, badge: CountdownBadge): Promise<void> {
  await stateCollection().updateOne(
    { _id: STATE_ID },
    {
      $set: { [`badges.${guild.id}`]: badge, updatedAt: new Date() },
      $unset: { [`uploads.${guild.id}`]: "" },
    },
  );
}

/** Throws when Discord's copy of the icon cannot be had: it may be ours. */
async function wearsPicture(guild: Guild, fingerprint: string) {
  const url = guild.iconURL({ size: 256, forceStatic: false });
  if (!url) return false;
  return isSamePicture(
    fingerprint,
    await fingerprintOf(await downloadImage(url)),
  );
}

/**
 * The last badge the guild got, if any. First finds out what became of an
 * upload whose end was not recorded. If another icon is up instead, that
 * day counts as done too: what a moderator chose stays until midnight.
 */
async function lastBadgeOf(guild: Guild): Promise<CountdownBadge | undefined> {
  const state = await stateCollection().findOne({ _id: STATE_ID });
  const recorded = state?.badges?.[guild.id];
  const upload = state?.uploads?.[guild.id];
  const { icon } = guild;
  if (!upload || upload.iconBefore === icon) return recorded;

  const { targetDate, daysLeft, fingerprint } = upload;
  const badge = {
    targetDate,
    daysLeft,
    icon: (await wearsPicture(guild, fingerprint))
      ? icon
      : (recorded?.icon ?? null),
  };
  await closeUpload(guild, badge);
  return badge;
}

/**
 * Make this picture the guild's icon, on record as that day's badge. If the
 * end cannot be recorded, the next run finds the badge by its picture.
 */
async function uploadBadge(
  guild: Guild,
  picture: Buffer,
  day: CountdownDay,
): Promise<void> {
  await openUpload(guild, {
    ...day,
    iconBefore: guild.icon,
    fingerprint: await fingerprintOf(picture),
  });
  const { icon } = await guild.setIcon(
    picture,
    `Countdown: ${day.daysLeft} days until ${day.targetDate}`,
  );
  await closeUpload(guild, { ...day, icon });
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
  badge: CountdownBadge | undefined,
  targetDateLabel: string,
  logPrefix: string,
): Promise<void> {
  if (!badge?.icon || badge.icon !== guild.icon) {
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

  const badge = await lastBadgeOf(guild);

  if (daysRemaining <= 0) {
    await restoreBaseIcon(
      jobConfiguration,
      guild,
      badge,
      targetDateLabel,
      logPrefix,
    );
    return;
  }

  // A second upload would undo what a moderator chose since the first.
  if (
    badge?.targetDate === targetDateLabel &&
    badge.daysLeft === daysRemaining
  ) {
    consoleLog(
      "=",
      `${logPrefix} 📅 Today's badge (${daysRemaining} days) has been up — leaving the icon`,
    );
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
  await uploadBadge(guild, overlaidBuffer, {
    targetDate: targetDateLabel,
    daysLeft: daysRemaining,
  });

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
