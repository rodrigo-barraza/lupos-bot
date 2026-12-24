/**
 * Shared utilities for slash commands.
 * Consolidates duplicated helpers from beatup, guesswho, heatmap,
 * leaderboard, mentions, shock, and wordcloud commands.
 */

import MongoService from "#root/services/MongoService.ts";
import { MONGO_DB_NAME } from "#root/constants.ts";
import TemporalHelpers from "#root/utilities/TemporalHelpers.ts";
import { EmbedBuilder, Guild } from "discord.js";
import type {
  ChatInputCommandInteraction,
  GuildMember,
  SlashCommandBuilder,
  SlashCommandIntegerOption,
  SlashCommandOptionsOnlyBuilder,
  User,
} from "discord.js";
import { Db } from "mongodb";
import { chromium } from "playwright";
import { MILLISECONDS_PER_DAY } from "@rodrigo-barraza/utilities-library";

// ─── Database ─────────────────────────────────────────────────────────

/** The end reason of a collector that the game stopped itself. */
export const STOPPED = "manually stopped";

/**
 * Returns the Lupos database instance from the local Mongo client.
 */
export function getMongoDb(): Db {
  const localMongo = MongoService.getClient("local");
  if (!localMongo)
    throw new Error("MongoService: local client not initialized");
  return localMongo.db(MONGO_DB_NAME);
}

// ─── Time Helpers ─────────────────────────────────────────────────────

/**
 * Computes a start date offset from now by the given years/months/days.
 * A month shorter than today's date ends the step on its last day: one
 * month before 31 March is the last of February.
 * Returns { startDate: Date, unixStartDate: number }.
 */
export function computeStartDate(
  years: number,
  months: number,
  days: number,
): { startDate: Date; unixStartDate: number } {
  const unixStartDate = TemporalHelpers.toEpochMs(
    TemporalHelpers.minus(TemporalHelpers.fromMillis(Date.now()), {
      years,
      months,
      days,
    }),
  );
  return { startDate: new Date(unixStartDate), unixStartDate };
}

/**
 * Formats a human-readable time period string.
 */
export function formatTimePeriod(
  years: number,
  months: number,
  days: number,
  fallback = "All time",
): string {
  const parts: string[] = [];
  if (years > 0) parts.push(`${years} year${years !== 1 ? "s" : ""}`);
  if (months > 0) parts.push(`${months} month${months !== 1 ? "s" : ""}`);
  if (days > 0) parts.push(`${days} day${days !== 1 ? "s" : ""}`);

  if (parts.length === 0) return fallback;
  return "Last " + parts.join(", ");
}

// ─── Slash-Command Time Period Options ────────────────────────────────

/**
 * Appends the standard years/months/days look-back integer options to a
 * slash-command builder. Ranges are normalized across all commands:
 * years 0-7, months 0-12, days 0-31.
 */
export function addTimePeriodOptions(
  builder: SlashCommandBuilder | SlashCommandOptionsOnlyBuilder,
): SlashCommandOptionsOnlyBuilder {
  return builder
    .addIntegerOption((option: SlashCommandIntegerOption) =>
      option
        .setName("years")
        .setDescription("Number of years to look back")
        .setRequired(false)
        .setMinValue(0)
        .setMaxValue(7),
    )
    .addIntegerOption((option: SlashCommandIntegerOption) =>
      option
        .setName("months")
        .setDescription("Number of months to look back")
        .setRequired(false)
        .setMinValue(0)
        .setMaxValue(12),
    )
    .addIntegerOption((option: SlashCommandIntegerOption) =>
      option
        .setName("days")
        .setDescription("Number of days to look back")
        .setRequired(false)
        .setMinValue(0)
        .setMaxValue(31),
    );
}

/** How far back to look; all zero means "no period was chosen". */
export interface Lookback {
  years: number;
  months: number;
  days: number;
}

/** The period used when none is chosen, in place of the server's lifetime. */
export type DefaultPeriod = Partial<Lookback> & { label?: string };

export interface ResolvedPeriod extends Lookback {
  startDate: Date;
  unixStartDate: number;
  label: string;
  /** Nobody chose a period: it runs from the server's creation. */
  isLifetime: boolean;
}

/**
 * The window a statistic covers, for the slash commands and the HTTP
 * routes alike. With nothing chosen and no `defaultPeriod` that is the
 * server's lifetime (1 year outside a guild). It never starts before the
 * server existed.
 */
export function resolveLookback(
  chosen: Lookback,
  guild: Pick<Guild, "createdTimestamp"> | null | undefined,
  defaultPeriod?: DefaultPeriod,
): ResolvedPeriod {
  const nothingChosen = !chosen.years && !chosen.months && !chosen.days;
  const isLifetime = nothingChosen && !defaultPeriod;
  const fallback = defaultPeriod ?? { years: guild ? 0 : 1 };
  const { years = 0, months = 0, days = 0 } = nothingChosen ? fallback : chosen;

  const createdTimestamp = guild?.createdTimestamp ?? 0;
  const unixStartDate =
    isLifetime && guild
      ? createdTimestamp
      : Math.max(
          createdTimestamp,
          computeStartDate(years, months, days).unixStartDate,
        );
  const label = isLifetime
    ? "Server lifetime (default)"
    : (nothingChosen && defaultPeriod?.label) ||
      formatTimePeriod(years, months, days);

  const startDate = new Date(unixStartDate);
  return { years, months, days, startDate, unixStartDate, label, isLifetime };
}

/**
 * Reads the years/months/days options (see addTimePeriodOptions) and resolves
 * the look-back window plus a human-readable label. A command can override
 * the server's lifetime as the default via `defaultPeriod` (e.g.
 * leaderboard's "Last 7 days (default)").
 */
export function resolvePeriod(
  interaction: ChatInputCommandInteraction,
  defaultPeriod?: DefaultPeriod,
): ResolvedPeriod {
  const chosen: Lookback = {
    years: interaction.options.getInteger("years") ?? 0,
    months: interaction.options.getInteger("months") ?? 0,
    days: interaction.options.getInteger("days") ?? 0,
  };
  return resolveLookback(chosen, interaction.guild, defaultPeriod);
}

// ─── Display Helpers ──────────────────────────────────────────────────

/**
 * Returns a medal emoji for leaderboard positions 0-4.
 */
export function getMedal(index: number): string {
  switch (index) {
    case 0:
      return "🥇";
    case 1:
      return "🥈";
    case 2:
      return "🥉";
    case 3:
    case 4:
      return "🏅";
    default:
      return "  ";
  }
}

/** The picture someone goes by in this server, or else everywhere. */
export function serverAvatarOf(
  { guild }: ChatInputCommandInteraction,
  user: User,
): string {
  const member = guild?.members.cache.get(user.id);
  return (member ?? user).displayAvatarURL({ size: 128 });
}

/** Discord's maximum embed description length. */
export const EMBED_DESCRIPTION_LIMIT = 4096;

/**
 * Truncates text to `max` characters at a line boundary, appending "…"
 * when anything was cut.
 */
export function truncateAtLineBoundary(
  text: string,
  max = EMBED_DESCRIPTION_LIMIT,
): string {
  if (text.length <= max) return text;
  const slice = text.slice(0, max - 1); // leave room for the ellipsis
  const lastNewline = slice.lastIndexOf("\n");
  const cut = lastNewline > 0 ? slice.slice(0, lastNewline) : slice;
  return cut + "…";
}

export interface LeaderboardEmbedOptions<T> {
  title: string;
  color: number;
  /** Preamble text rendered above the ranked lines. */
  description?: string;
  /** Entries already sorted by the caller (best first). */
  entries: T[];
  /**
   * Formats one ranked line. `index` is the entry's position in `entries`
   * (0-based), `medal` comes from getMedal, and `section` says whether the
   * line is being rendered in the top list or the bottom list.
   */
  formatLine: (
    entry: T,
    index: number,
    medal: string,
    section: "top" | "bottom",
  ) => string;
  /** How many leading entries to render (default: all). */
  topN?: number;
  /**
   * When set and there are more entries than `topN`, also renders the last
   * `bottomN` entries (worst first), each formatted with its original index.
   * An entry already in the top section is not repeated.
   */
  bottomN?: number;
  /** Bold header line above the top section. */
  topHeader?: string;
  /** Bold header line above the bottom section. */
  bottomHeader?: string;
  footer?: string;
}

/**
 * Builds a leaderboard embed from pre-sorted entries: medal/rank lines for
 * the top N and (optionally) a bottom-N "hall of shame" section. The total
 * description is truncated to Discord's 4096-character embed limit at a
 * line boundary.
 */
export function buildLeaderboardEmbed<T>(
  options: LeaderboardEmbedOptions<T>,
): EmbedBuilder {
  const {
    title,
    color,
    description,
    entries,
    formatLine,
    topN,
    bottomN,
    topHeader,
    bottomHeader,
    footer,
  } = options;

  const sections: string[] = [];
  if (description) sections.push(description.replace(/\n+$/, ""));

  const topCount = topN ?? entries.length;
  const topEntries = entries.slice(0, topCount);
  if (topEntries.length > 0) {
    const topLines = topEntries.map((entry: T, index: number) =>
      formatLine(entry, index, getMedal(index), "top"),
    );
    sections.push(
      topHeader
        ? `**${topHeader}**\n${topLines.join("\n")}`
        : topLines.join("\n"),
    );
  }

  if (bottomN && entries.length > topCount) {
    const bottomStart = Math.max(topCount, entries.length - bottomN);
    const bottomEntries = entries.slice(bottomStart).reverse();
    const bottomLines = bottomEntries.map((entry: T) => {
      const index = entries.indexOf(entry);
      return formatLine(entry, index, getMedal(index), "bottom");
    });
    sections.push(
      bottomHeader
        ? `**${bottomHeader}**\n${bottomLines.join("\n")}`
        : bottomLines.join("\n"),
    );
  }

  const embed = new EmbedBuilder()
    .setTitle(title)
    .setColor(color)
    .setTimestamp();

  if (sections.length > 0) {
    embed.setDescription(truncateAtLineBoundary(sections.join("\n\n")));
  }
  if (footer) {
    embed.setFooter({ text: footer });
  }

  return embed;
}

// ─── Moderation Helpers ───────────────────────────────────────────────

/** Discord's maximum timeout duration (28 days). */
export const MAX_TIMEOUT_DURATION_MS = 28 * MILLISECONDS_PER_DAY;

const GAME_TIMEOUTS_COLLECTION = "GameTimeouts";

let gameTimeoutsIndexEnsured = false;

function getGameTimeoutsCollection() {
  const collection = getMongoDb().collection(GAME_TIMEOUTS_COLLECTION);
  if (!gameTimeoutsIndexEnsured) {
    gameTimeoutsIndexEnsured = true;
    collection
      .createIndex({ userId: 1, guildId: 1 }, { unique: true })
      .catch((err: unknown) =>
        console.error("Failed to ensure GameTimeouts index:", err),
      );
  }
  return collection;
}

export interface GameTimeoutRecord {
  userId: string;
  guildId: string;
  /** Epoch ms when the timeout ends, exactly as Discord has it. */
  until: number;
  reason: string;
  at: number;
}

/**
 * Latest game-issued timeout for a member, or null. Distinguishes
 * game timeouts (ransomable via /gold ransom) from moderator ones.
 */
export async function fetchGameTimeout(
  guildId: string,
  userId: string,
): Promise<GameTimeoutRecord | null> {
  return (await getGameTimeoutsCollection().findOne({
    userId,
    guildId,
  })) as unknown as GameTimeoutRecord | null;
}

/** Removes the game-timeout record (timeout served or ransomed). */
export function clearGameTimeoutRecord(guildId: string, userId: string) {
  getGameTimeoutsCollection()
    .deleteOne({ userId, guildId })
    .catch((err: unknown) =>
      console.error("[gameTimeouts] Failed to clear record:", err),
    );
}

/** Whether the member is serving a timeout, whoever issued it. */
export function isTimedOut(member: GuildMember, now = Date.now()): boolean {
  return (member.communicationDisabledUntilTimestamp ?? 0) > now;
}

/**
 * Whether a game issued the timeout the member is serving. One that ends
 * at any other moment than the recorded one was set by a moderator since.
 */
export async function isGameTimeout(member: GuildMember): Promise<boolean> {
  const record = await fetchGameTimeout(member.guild.id, member.id);
  return (
    record !== null &&
    record.until === member.communicationDisabledUntilTimestamp
  );
}

/** Fire-and-forget: the ransom bookkeeping must never fail a game. */
function recordGameTimeout(member: GuildMember, until: number, reason: string) {
  try {
    getGameTimeoutsCollection()
      .updateOne(
        { userId: member.id, guildId: member.guild.id },
        { $set: { until, reason, at: Date.now() } },
        { upsert: true },
      )
      .catch((err: unknown) =>
        console.error("[gameTimeouts] Failed to record timeout:", err),
      );
  } catch (err: unknown) {
    console.error("[gameTimeouts] Failed to record timeout:", err);
  }
}

/**
 * Times out a guild member for losing/being hit by a game, clamping the
 * duration to Discord's 28-day maximum. Every successful timeout is
 * recorded in GameTimeouts so /gold ransom can tell game timeouts apart
 * from moderator ones. A game never touches a moderator's timeout, however
 * short, and never shortens one from another game. Never throws: returns
 * `{ ok: false, error }` when the member isn't moderatable, a moderator
 * has timed them out, or the API call fails ("missing permissions" for
 * Discord error 50013).
 */
export async function tryTimeoutMember(
  member: GuildMember,
  durationMs: number,
  reason: string,
): Promise<{ ok: boolean; error?: string }> {
  if (!member.moderatable) {
    return { ok: false, error: "missing permissions" };
  }

  const clampedDuration = Math.min(durationMs, MAX_TIMEOUT_DURATION_MS);

  try {
    if (isTimedOut(member)) {
      if (!(await isGameTimeout(member).catch(() => false))) {
        return { ok: false, error: "already timed out by a moderator" };
      }
      const servedUntil = member.communicationDisabledUntilTimestamp!;
      if (servedUntil >= Date.now() + clampedDuration) return { ok: true };
    }
    const { communicationDisabledUntilTimestamp: until } = await member.timeout(
      clampedDuration,
      reason,
    );
    if (until) recordGameTimeout(member, until, reason);
    return { ok: true };
  } catch (error: unknown) {
    if ((error as { code?: number }).code === 50013) {
      return { ok: false, error: "missing permissions" };
    }
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

// ─── Playwright ───────────────────────────────────────────────────────

/**
 * Returns platform-aware Playwright launch options.
 * Windows uses the bundled Chromium; Linux uses the system chromium.
 */
export function getPlaywrightOptions(): Record<string, unknown> {
  if (process.platform === "win32") {
    return { headless: true };
  }
  return {
    headless: true,
    executablePath: "/usr/bin/chromium",
    args: ["--no-sandbox"],
  };
}

/** How long a page may take to load, and then to draw. */
const RENDER_TIMEOUT_MS = 8_000;

/**
 * Renders an HTML document to a PNG buffer via headless Chromium.
 * Launches a browser per call (no shared instance yet), and always closes
 * it. The pages load d3 from a CDN and draw with it, so this throws —
 * within seconds, instead of returning a blank picture — when a script
 * cannot be loaded or nothing matching `drawnSelector` appears.
 */
export async function renderHtmlToPng(
  html: string,
  {
    width,
    height,
    drawnSelector,
  }: {
    width: number;
    height: number;
    drawnSelector: string;
  },
): Promise<Buffer> {
  const browser = await chromium.launch(getPlaywrightOptions());

  try {
    const page = await browser.newPage({ viewport: { width, height } });
    page.setDefaultTimeout(RENDER_TIMEOUT_MS);
    const unloaded: string[] = [];
    page.on("requestfailed", (request) => unloaded.push(request.url()));

    await page.setContent(html, { waitUntil: "load" });
    if (unloaded.length > 0) {
      throw new Error(`Could not load ${unloaded.join(", ")}`);
    }
    await page.waitForSelector(drawnSelector, { state: "attached" });

    return await page.screenshot({ type: "png" });
  } finally {
    await browser.close();
  }
}

/**
 * renderHtmlToPng for a command that still has something to say without
 * its picture: null, logged, when it could not be drawn.
 */
export async function tryRenderHtmlToPng(
  ...args: Parameters<typeof renderHtmlToPng>
): Promise<Buffer | null> {
  try {
    return await renderHtmlToPng(...args);
  } catch (error: unknown) {
    console.error("[renderHtmlToPng] No picture:", (error as Error).message);
    return null;
  }
}

// ─── Array Helpers ────────────────────────────────────────────────────

/**
 * Fisher-Yates in-place shuffle.
 */
export function shuffleArray<T>(array: T[]): void {
  for (let i = array.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [array[i], array[j]] = [array[j], array[i]];
  }
}
