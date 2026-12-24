// ============================================================
// CountdownIconJob.test.ts — Unit Tests
// ============================================================
// The last midnight before the target uploads a "1" badge; Discord
// keeps whatever was uploaded last. These pin that reaching the
// date is an upload of the pristine base icon, and only over the
// badge itself — across deploys, which is why the badge's hash is in
// the database.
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

/** A new container: nothing remembered, the same database. */
async function deploy() {
  vi.resetModules();
  ({ updateCountdownIcon, default: CountdownIconJob } =
    await import("#root/jobs/scheduled/CountdownIconJob.ts"));
}

beforeEach(async () => {
  db.reset();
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

/** What Discord does with an icon: `guild.icon` becomes the picture's hash. */
function makeGuild() {
  const guild = {
    id: TEST_GUILD_ID,
    icon: "chosen-by-a-moderator",
    iconURL: () => null,
    setIcon: vi.fn(async (picture: Buffer, _reason: string) => {
      guild.icon = createHash("md5").update(picture).digest("hex");
      return guild;
    }),
  };
  const client = {
    guilds: { cache: new Map([[TEST_GUILD_ID, guild]]) },
  } as unknown as Client;
  const configuration = {
    client,
    guildId: TEST_GUILD_ID,
    targetDate: TARGET,
    baseIconFilename: TEST_BASE_ICON,
  };
  return { guild, configuration };
}

async function writeTestBaseIcon(): Promise<Buffer> {
  const buffer = await sharp({
    create: {
      width: 32,
      height: 32,
      channels: 4,
      background: { r: 10, g: 20, b: 30, alpha: 1 },
    },
  })
    .png()
    .toBuffer();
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

const HOUR = 60 * 60_000;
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
    cleanTestFiles();
  });

  /** The day before the target: the guild ends up wearing a "1". */
  async function lastBadge() {
    const baseIcon = await writeTestBaseIcon();
    const { guild, configuration } = makeGuild();
    expect(await updateCountdownIcon(configuration)).toBe(false);
    expect(guild.setIcon.mock.calls[0][1]).toContain("1 days until 2026-12-24");
    return { baseIcon, guild, configuration, badge: guild.icon };
  }

  it("overlays a number while the target date is ahead", async () => {
    const { baseIcon, guild } = await lastBadge();
    expect(guild.setIcon).toHaveBeenCalledTimes(1);
    const [uploaded] = guild.setIcon.mock.calls[0];
    expect(Buffer.compare(uploaded, baseIcon)).not.toBe(0);
  });

  it("restores the pristine base icon once the target date is reached", async () => {
    const { baseIcon, guild, configuration } = await lastBadge();
    vi.setSystemTime(TARGET);
    expect(await updateCountdownIcon(configuration)).toBe(true);

    const [uploaded, reason] = guild.setIcon.mock.calls[1];
    expect(Buffer.compare(uploaded, baseIcon)).toBe(0);
    expect(reason).toContain("base icon restored");
  });

  it("restores the base icon when a deploy falls between the last badge and the date", async () => {
    const { baseIcon, guild, configuration } = await lastBadge();
    await deploy();
    vi.setSystemTime(TARGET);
    expect(await updateCountdownIcon(configuration)).toBe(true);
    expect(Buffer.compare(guild.setIcon.mock.calls[1][0], baseIcon)).toBe(0);
  });

  it("leaves the icon the moderators chose after the last badge", async () => {
    const { guild, configuration } = await lastBadge();
    guild.icon = "chosen-by-a-moderator";
    vi.setSystemTime(TARGET);
    expect(await updateCountdownIcon(configuration)).toBe(true);
    expect(guild.icon).toBe("chosen-by-a-moderator");
  });

  it("leaves the icon alone in a new process that knows of no badge", async () => {
    await writeTestBaseIcon();
    const { guild, configuration } = makeGuild();
    vi.setSystemTime(TARGET.getTime() + 24 * HOUR);
    expect(await updateCountdownIcon(configuration)).toBe(true);
    expect(guild.setIcon).not.toHaveBeenCalled();
  });

  it("does not restore twice, though the database failed right after the first time", async () => {
    const { guild, configuration } = await lastBadge();
    vi.setSystemTime(TARGET);
    const down = vi
      .spyOn(db.collection("BotState"), "updateOne")
      .mockRejectedValue(new Error("mongo down"));
    await updateCountdownIcon(configuration);
    down.mockRestore();
    guild.icon = "chosen-by-a-moderator";

    await deploy();
    expect(await updateCountdownIcon(configuration)).toBe(true);
    expect(guild.icon).toBe("chosen-by-a-moderator");
  });

  it("stores a badge later when the database was away", async () => {
    vi.spyOn(db.collection("BotState"), "updateOne").mockRejectedValueOnce(
      new Error("mongo down"),
    );
    const { guild, badge, configuration } = await lastBadge();
    expect(db.collection("BotState").documents).toEqual([]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(db.collection("BotState").documents[0].uploadedIcon).toEqual({
      [TEST_GUILD_ID]: badge,
    });

    await deploy();
    vi.setSystemTime(TARGET);
    await updateCountdownIcon(configuration);
    expect(guild.icon).not.toBe(badge);
  });

  it("keeps the schedule alive when the base icon cannot be found", async () => {
    const { guild, configuration } = await lastBadge();
    cleanTestFiles();
    vi.setSystemTime(TARGET);
    expect(await updateCountdownIcon(configuration)).toBe(false);
    expect(guild.setIcon).toHaveBeenCalledTimes(1);
  });

  it("tries again at midnight when the upload is refused", async () => {
    const { guild, configuration, badge } = await lastBadge();
    vi.setSystemTime(TARGET.getTime() + 12 * HOUR);
    guild.setIcon.mockRejectedValueOnce(new Error("no network"));

    CountdownIconJob.startJob(configuration);
    await vi.advanceTimersByTimeAsync(0);
    expect(guild.icon).toBe(badge);
    await vi.advanceTimersByTimeAsync(13 * HOUR);
    expect(guild.icon).not.toBe(badge);
    // Restored: nothing is left scheduled.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("changes the day at the bot's midnight, wherever the process runs", async () => {
    vi.stubEnv("TZ", "Asia/Tokyo");
    const { guild, configuration, badge } = await lastBadge();
    CountdownIconJob.startJob(configuration);
    await vi.waitFor(() => expect(guild.setIcon).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(11.9 * HOUR);
    expect(guild.icon).toBe(badge);
    await vi.advanceTimersByTimeAsync(0.2 * HOUR);
    expect(guild.setIcon.mock.lastCall![1]).toContain("base icon restored");
  });

  it("does not let a slow upload put yesterday's badge over the base icon", async () => {
    const { guild, configuration, badge } = await lastBadge();
    let answer!: () => void;
    const upload = guild.setIcon.getMockImplementation()!;
    guild.setIcon.mockImplementationOnce(async (...icon) => {
      await new Promise<void>((resolve) => (answer = resolve));
      return upload(...icon);
    });
    CountdownIconJob.startJob(configuration);
    await vi.waitFor(() => expect(guild.setIcon).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(13 * HOUR);
    answer();
    await vi.waitFor(() => expect(guild.setIcon).toHaveBeenCalledTimes(3));
    expect(guild.icon).not.toBe(badge);
  });
});
