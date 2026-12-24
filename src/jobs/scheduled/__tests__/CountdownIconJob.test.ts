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
import { DiscordAPIError } from "discord.js";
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
    cleanTestFiles();
  });

  /** The day before the target: the guild ends up wearing a "1". */
  async function lastBadge(duringUpload = () => {}) {
    const baseIcon = await writeTestBaseIcon();
    const { guild, configuration } = makeGuild();
    const upload = guild.setIcon.getMockImplementation()!;
    guild.setIcon.mockImplementationOnce(async (...icon) => {
      duringUpload();
      return upload(...icon);
    });
    await updateCountdownIcon(configuration);
    expect(guild.setIcon.mock.calls[0][1]).toContain("1 days until 2026-12-24");
    return { baseIcon, guild, configuration, badge: guild.icon };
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
    const { baseIcon, guild, configuration } = await lastBadge(() => {
      databaseDown = true;
    });
    databaseDown = false;
    await deploy();
    vi.setSystemTime(TARGET);
    await updateCountdownIcon(configuration);
    expect(guild.icon).toBe(hashOf(baseIcon));

    guild.icon = "chosen-by-a-moderator";
    await deploy();
    await updateCountdownIcon(configuration);
    expect(guild.icon).toBe("chosen-by-a-moderator");
  });

  it("restores the base icon though a later badge never went up", async () => {
    const { baseIcon, guild, configuration } = await lastBadge();
    guild.setIcon.mockRejectedValueOnce(new Error("no network"));
    await expect(updateCountdownIcon(configuration)).rejects.toThrow();
    await deploy();
    vi.setSystemTime(TARGET);
    await updateCountdownIcon(configuration);
    expect(guild.icon).toBe(hashOf(baseIcon));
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
    guild.icon = "chosen-by-a-moderator";
    await deploy();
    vi.setSystemTime(TARGET);
    await updateCountdownIcon(configuration);
    expect(guild.icon).toBe("chosen-by-a-moderator");
  });

  it("leaves the icon the moderators chose after Discord refused a badge", async () => {
    const { guild, configuration } = await lastBadge();
    guild.setIcon.mockRejectedValueOnce(
      new DiscordAPIError(
        { code: 50013, message: "Missing Permissions" },
        50013,
        403,
        "PATCH",
        "u",
        {},
      ),
    );
    await expect(updateCountdownIcon(configuration)).rejects.toThrow();
    guild.icon = "chosen-by-a-moderator";
    await deploy();
    vi.setSystemTime(TARGET);
    await updateCountdownIcon(configuration);
    expect(guild.icon).toBe("chosen-by-a-moderator");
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
    guild.icon = "chosen-by-a-moderator";

    await deploy();
    await updateCountdownIcon(configuration);
    expect(guild.icon).toBe("chosen-by-a-moderator");
  });

  it("records a badge later when the database was away", async () => {
    const { badge } = await lastBadge(() => {
      databaseDown = true;
    });
    databaseDown = false;
    const [state] = db.collection("BotState").documents;
    expect(state.uploadedIcon).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(state).toMatchObject({
      uploadedIcon: { [TEST_GUILD_ID]: badge },
      uploading: {},
    });
  });

  it("tries again within minutes when the base icon cannot be found or put back", async () => {
    const { baseIcon, guild, configuration, badge } = await lastBadge();
    cleanTestFiles();
    vi.setSystemTime(TARGET.getTime() + 12 * HOUR);
    CountdownIconJob.startJob(configuration);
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
    await vi.waitFor(() => expect(guild.setIcon).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(11.9 * HOUR);
    expect(guild.icon).toBe(badge);
    await vi.advanceTimersByTimeAsync(0.2 * HOUR);
    expect(guild.icon).toBe(hashOf(baseIcon));
  });

  it("does not let a slow upload put yesterday's badge over the base icon", async () => {
    const { baseIcon, guild, configuration } = await lastBadge();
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
    expect(guild.icon).toBe(hashOf(baseIcon));
  });
});
