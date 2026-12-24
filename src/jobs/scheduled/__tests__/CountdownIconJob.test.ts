// ============================================================
// CountdownIconJob.test.ts — Unit Tests
// ============================================================
// The last midnight before the target uploads a "1" badge; Discord
// keeps whatever was uploaded last. These pin that reaching the
// date is an upload of the pristine base icon, and only over the
// badge itself — across deploys, which is why what went up is in the
// database — and that an icon the moderators chose is left alone.
// ============================================================

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import type { Client } from "discord.js";
import { createFakeDb } from "#root/services/__tests__/support/fakeMongo.ts";

const db = createFakeDb();
vi.mock("#root/services/MongoService.ts", () => ({
  default: { getDb: () => db },
}));

const { BASE_ICON_DIR } =
  await import("#root/jobs/scheduled/CountdownIconJob.ts");
type Job = typeof import("#root/jobs/scheduled/CountdownIconJob.ts");
let updateCountdownIcon: Job["updateCountdownIcon"];
let CountdownIconJob: Job["default"];
/** Whether the database takes no writes. */
let databaseDown = false;

/** A new container: nothing remembered, the same database. */
async function deploy() {
  vi.resetModules();
  ({ updateCountdownIcon, default: CountdownIconJob } =
    await import("#root/jobs/scheduled/CountdownIconJob.ts"));
}

beforeEach(async () => {
  db.reset();
  databaseDown = false;
  const states = db.collection("BotState");
  const write = states.updateOne.bind(states);
  vi.spyOn(states, "updateOne").mockImplementation(async (...args) => {
    if (databaseDown) throw new Error("mongo down");
    return write(...args);
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  await deploy();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const TEST_GUILD_ID = "countdown-icon-job-test-guild";
const TEST_BASE_ICON = `${TEST_GUILD_ID}-base.png`;

const MODERATORS_ICON = "chosen-by-a-moderator";

/**
 * What Discord does with an icon: `guild.icon` becomes the picture's hash,
 * and the picture is served from there, encoded anew.
 */
function makeGuild() {
  const pictures = new Map<string, Buffer>();
  const guild = {
    id: TEST_GUILD_ID,
    icon: MODERATORS_ICON,
    iconURL: () => `https://cdn.test/${guild.icon}`,
    setIcon: vi.fn(async (picture: Buffer, _reason: string) => {
      guild.icon = createHash("md5").update(picture).digest("hex");
      pictures.set(guild.icon, picture);
      return guild;
    }),
  };
  const cdn = vi.fn(async (url: string) => {
    const picture =
      pictures.get(url.split("/").pop()!) ?? (await solidIcon("teal"));
    return new Response(
      new Uint8Array(await sharp(picture).resize(128).webp().toBuffer()),
    );
  });
  vi.stubGlobal("fetch", cdn);
  const client = {
    guilds: { cache: new Map([[TEST_GUILD_ID, guild]]) },
  } as unknown as Client;
  const configuration = {
    client,
    guildId: TEST_GUILD_ID,
    targetDate: TARGET,
    baseIconFilename: TEST_BASE_ICON,
  };
  return { guild, cdn, configuration };
}

const solidIcon = (background: string) =>
  sharp({ create: { width: 256, height: 256, channels: 4, background } })
    .png()
    .toBuffer();

async function writeTestBaseIcon(): Promise<Buffer> {
  const buffer = await solidIcon("rgb(10, 120, 200)");
  fs.writeFileSync(path.join(BASE_ICON_DIR, TEST_BASE_ICON), buffer);
  return buffer;
}

function cleanTestFiles() {
  for (const name of fs.readdirSync(BASE_ICON_DIR)) {
    if (name.includes(TEST_GUILD_ID)) {
      fs.rmSync(path.join(BASE_ICON_DIR, name));
    }
  }
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Christmas Eve starts in Los Angeles, where the bot lives. */
const TARGET = new Date("2026-12-24T08:00:00Z");

describe("CountdownIconJob", () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout"],
      now: TARGET.getTime() - 12 * HOUR,
    });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    cleanTestFiles();
  });

  /** The day before the target: the guild ends up wearing a "1". */
  async function lastBadge() {
    const baseIcon = await writeTestBaseIcon();
    const scene = makeGuild();
    await updateCountdownIcon(scene.configuration);
    expect(scene.guild.setIcon.mock.calls[0][1]).toContain(
      "1 days until 2026-12-24",
    );
    return { ...scene, baseIcon, badge: scene.guild.icon };
  }

  /** The same, but nothing can be recorded once the upload has begun. */
  async function unrecordedBadge() {
    const baseIcon = await writeTestBaseIcon();
    const scene = makeGuild();
    const upload = scene.guild.setIcon.getMockImplementation()!;
    scene.guild.setIcon.mockImplementationOnce(async (...icon) => {
      databaseDown = true;
      return upload(...icon);
    });
    await expect(updateCountdownIcon(scene.configuration)).rejects.toThrow(
      "mongo down",
    );
    databaseDown = false;
    return { ...scene, baseIcon };
  }

  /** The last badge gets no further than the bot's own network. */
  async function badgeThatNeverWentUp() {
    const baseIcon = await writeTestBaseIcon();
    const scene = makeGuild();
    vi.setSystemTime(TARGET.getTime() - 36 * HOUR);
    await updateCountdownIcon(scene.configuration);
    vi.setSystemTime(TARGET.getTime() - 12 * HOUR);
    scene.guild.setIcon.mockRejectedValueOnce(new Error("no network"));
    await expect(updateCountdownIcon(scene.configuration)).rejects.toThrow(
      "no network",
    );
    return { ...scene, baseIcon };
  }

  const hashOf = (picture: Buffer) =>
    createHash("md5").update(picture).digest("hex");

  it("overlays a number while the target date is ahead", async () => {
    const { baseIcon, guild, badge } = await lastBadge();
    expect(guild.setIcon).toHaveBeenCalledTimes(1);
    expect(badge).not.toBe(hashOf(baseIcon));
  });

  it("restores the pristine base icon once the target date is reached", async () => {
    const { baseIcon, guild, configuration } = await lastBadge();
    vi.setSystemTime(TARGET);
    await updateCountdownIcon(configuration);
    expect(guild.icon).toBe(hashOf(baseIcon));
    expect(guild.setIcon.mock.lastCall![1]).toContain("base icon restored");
  });

  it("restores the base icon when a deploy falls between the last badge and the date", async () => {
    const { baseIcon, guild, configuration } = await lastBadge();
    await deploy();
    vi.setSystemTime(TARGET);
    await updateCountdownIcon(configuration);
    expect(guild.icon).toBe(hashOf(baseIcon));
  });

  it("restores the base icon though the last badge could not be recorded before a deploy", async () => {
    const { baseIcon, guild, configuration } = await unrecordedBadge();
    await deploy();
    vi.setSystemTime(TARGET);
    await updateCountdownIcon(configuration);
    expect(guild.icon).toBe(hashOf(baseIcon));

    guild.icon = MODERATORS_ICON;
    await deploy();
    await updateCountdownIcon(configuration);
    expect(guild.icon).toBe(MODERATORS_ICON);
  });

  it("restores the base icon though a later badge never went up", async () => {
    const { baseIcon, guild, configuration } = await badgeThatNeverWentUp();
    await deploy();
    vi.setSystemTime(TARGET);
    await updateCountdownIcon(configuration);
    expect(guild.icon).toBe(hashOf(baseIcon));
  });

  it("leaves the icon a moderator chose after a badge that never went up", async () => {
    const { guild, configuration } = await badgeThatNeverWentUp();
    guild.icon = MODERATORS_ICON;
    await deploy();
    vi.setSystemTime(TARGET);
    await updateCountdownIcon(configuration);
    await updateCountdownIcon(configuration);
    expect(guild.icon).toBe(MODERATORS_ICON);
  });

  it("leaves the icon alone while it cannot tell whose it is", async () => {
    const { baseIcon, guild, cdn, configuration } = await unrecordedBadge();
    const badge = guild.icon;
    await deploy();
    vi.setSystemTime(TARGET);
    cdn.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(updateCountdownIcon(configuration)).rejects.toThrow("503");
    expect(guild.icon).toBe(badge);
    await updateCountdownIcon(configuration);
    expect(guild.icon).toBe(hashOf(baseIcon));
  });

  it.each([
    ["recorded", lastBadge],
    ["not recorded", unrecordedBadge],
  ])("puts no badge up again on the day it went up, %s", async (_, start) => {
    vi.setSystemTime(TARGET.getTime() - 12 * HOUR);
    const { guild, configuration } = await start();
    await deploy();
    await updateCountdownIcon(configuration);
    guild.icon = MODERATORS_ICON;
    await deploy();
    await updateCountdownIcon(configuration);
    expect(guild.setIcon).toHaveBeenCalledTimes(1);
    expect(guild.icon).toBe(MODERATORS_ICON);
  });

  it("puts the next day's badge over an icon the moderators chose", async () => {
    await writeTestBaseIcon();
    const { guild, configuration } = makeGuild();
    vi.setSystemTime(TARGET.getTime() - 36 * HOUR);
    await updateCountdownIcon(configuration);
    guild.icon = MODERATORS_ICON;
    vi.setSystemTime(TARGET.getTime() - 12 * HOUR);
    await updateCountdownIcon(configuration);
    expect(guild.setIcon.mock.calls.map(([, reason]) => reason)).toEqual([
      "Countdown: 2 days until 2026-12-24",
      "Countdown: 1 days until 2026-12-24",
    ]);
  });

  it("uploads no badge it could not account for", async () => {
    await writeTestBaseIcon();
    const { guild, configuration } = makeGuild();
    databaseDown = true;
    await expect(updateCountdownIcon(configuration)).rejects.toThrow(
      "mongo down",
    );
    expect(guild.setIcon).not.toHaveBeenCalled();
  });

  it("leaves the icon the moderators chose after the last badge", async () => {
    const { guild, configuration } = await lastBadge();
    guild.icon = MODERATORS_ICON;
    await deploy();
    vi.setSystemTime(TARGET);
    await updateCountdownIcon(configuration);
    expect(guild.icon).toBe(MODERATORS_ICON);
  });

  it("leaves the icon alone in a new process that knows of no badge", async () => {
    await writeTestBaseIcon();
    const { guild, configuration } = makeGuild();
    vi.setSystemTime(TARGET.getTime() + 24 * HOUR);
    await updateCountdownIcon(configuration);
    expect(guild.setIcon).not.toHaveBeenCalled();
  });

  it("does not restore twice, though the database failed right after the first time", async () => {
    const { guild, configuration } = await lastBadge();
    vi.setSystemTime(TARGET);
    databaseDown = true;
    await updateCountdownIcon(configuration);
    databaseDown = false;
    guild.icon = MODERATORS_ICON;

    await deploy();
    await updateCountdownIcon(configuration);
    expect(guild.icon).toBe(MODERATORS_ICON);
  });

  it("records a badge within minutes when the database was away, and uploads it once", async () => {
    await writeTestBaseIcon();
    const { guild, configuration } = makeGuild();
    const upload = guild.setIcon.getMockImplementation()!;
    guild.setIcon.mockImplementationOnce(async (...icon) => {
      databaseDown = true;
      return upload(...icon);
    });
    CountdownIconJob.startJob(configuration);
    await vi.waitFor(() => expect(databaseDown).toBe(true));
    await vi.advanceTimersByTimeAsync(0.5 * MINUTE);
    databaseDown = false;
    const [state] = db.collection("BotState").documents;
    expect(state.badges).toBeUndefined();
    await vi.advanceTimersByTimeAsync(MINUTE);
    await vi.waitFor(() =>
      expect(state).toMatchObject({
        badges: { [TEST_GUILD_ID]: { icon: guild.icon, daysLeft: 1 } },
        uploads: {},
      }),
    );
    expect(guild.setIcon).toHaveBeenCalledTimes(1);
  });

  it("tries again within minutes when the base icon cannot be found or put back", async () => {
    const { baseIcon, guild, cdn, configuration, badge } = await lastBadge();
    cleanTestFiles();
    vi.setSystemTime(TARGET.getTime() + 12 * HOUR);
    cdn.mockRejectedValueOnce(new Error("no network"));
    CountdownIconJob.startJob(configuration);
    await vi.waitFor(() => expect(cdn).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(0);
    expect(guild.icon).toBe(badge);

    fs.writeFileSync(path.join(BASE_ICON_DIR, TEST_BASE_ICON), baseIcon);
    guild.setIcon.mockRejectedValueOnce(new Error("no network"));
    await vi.advanceTimersByTimeAsync(1.5 * MINUTE);
    expect(guild.setIcon).toHaveBeenCalledTimes(2);
    expect(guild.icon).toBe(badge);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(guild.icon).toBe(hashOf(baseIcon));
  });

  it("changes the day at the bot's midnight, wherever the process runs", async () => {
    vi.stubEnv("TZ", "Asia/Tokyo");
    const { baseIcon, guild, configuration, badge } = await lastBadge();
    CountdownIconJob.startJob(configuration);
    await vi.advanceTimersByTimeAsync(11.9 * HOUR);
    expect(guild.icon).toBe(badge);
    await vi.advanceTimersByTimeAsync(0.2 * HOUR);
    expect(guild.icon).toBe(hashOf(baseIcon));
  });

  it("does not let a slow upload put yesterday's badge over the base icon", async () => {
    const baseIcon = await writeTestBaseIcon();
    const { guild, configuration } = makeGuild();
    let answer!: () => void;
    const upload = guild.setIcon.getMockImplementation()!;
    guild.setIcon.mockImplementationOnce(async (...icon) => {
      await new Promise<void>((resolve) => (answer = resolve));
      return upload(...icon);
    });
    CountdownIconJob.startJob(configuration);
    await vi.waitFor(() => expect(guild.setIcon).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(13 * HOUR);
    answer();
    await vi.waitFor(() => expect(guild.setIcon).toHaveBeenCalledTimes(2));
    expect(guild.icon).toBe(hashOf(baseIcon));
  });
});
