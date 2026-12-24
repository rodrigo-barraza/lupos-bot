// ============================================================
// BirthdayJob.test.ts — the role follows the month, for everyone
// ============================================================
// Right after a start discord.js knows almost no member, so the job has to
// reach the people it does not have in memory.
// ============================================================

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { MongoClient } from "mongodb";
import {
  crowd,
  GUILD_ID,
  makeFakeGuild,
  networkError,
} from "#root/jobs/__tests__/support/fakeGuild.ts";

const ROLE = "777";
vi.mock("#root/config.ts", () => ({
  default: {
    GUILD_ID_PRIMARY: "609471635308937237",
    ROLE_ID_BIRTHDAY_MONTH: "777",
  },
}));
vi.mock("#root/arrays/birthdays.ts", () => ({
  default: [{ month: "December", users: ["listed.by.name"] }],
}));

const mongo = {} as MongoClient;
let getUserIdsForMonth: ReturnType<typeof vi.spyOn>;
let assignBirthdayRoles: typeof import("#root/jobs/scheduled/BirthdayJob.ts").assignBirthdayRoles;

// The first load can take longer than a hook may on a busy machine.
await import("#root/jobs/scheduled/BirthdayJob.ts");

beforeEach(async () => {
  vi.resetModules(); // the shared member list outlives a pass on purpose
  vi.useFakeTimers({ now: new Date("2026-12-24T10:00:00Z") });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  ({ assignBirthdayRoles } =
    await import("#root/jobs/scheduled/BirthdayJob.ts"));
  const { default: BirthdayOnboarding } =
    await import("#root/services/discord/BirthdayOnboarding.ts");
  getUserIdsForMonth = vi
    .spyOn(BirthdayOnboarding, "getUserIdsForMonth")
    .mockResolvedValue(["500001"]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function decemberGuild() {
  return makeFakeGuild({
    roleIds: [ROLE],
    people: [
      ...crowd(1500), // two pages of the member list
      { id: "500001" },
      { id: "500002", username: "listed.by.name" },
      { id: "500003", roleIds: [ROLE] }, // November's
    ],
  });
}

describe("assignBirthdayRoles", () => {
  it("reaches members who are not in memory, both to give and to take", async () => {
    const scene = decemberGuild();
    await assignBirthdayRoles(scene.client, mongo);
    expect(scene.guild.id).toBe(GUILD_ID);
    expect(getUserIdsForMonth).toHaveBeenCalledWith(mongo, 12);
    expect(scene.holders(ROLE)).toEqual(["500001", "500002"]);
    expect(scene.listMembers).toHaveBeenCalledTimes(2);
  });

  it("takes no role away when the stored birthdays cannot be read", async () => {
    const scene = decemberGuild();
    scene.addRole.mockClear();
    getUserIdsForMonth.mockRejectedValue(new Error("mongo down"));
    await expect(assignBirthdayRoles(scene.client, mongo)).rejects.toThrow(
      "mongo down",
    );
    expect(scene.removeRole).not.toHaveBeenCalled();
    expect(scene.holders(ROLE)).toEqual(["500003"]);
  });

  it("does the rest when one change fails, and asks to be run again", async () => {
    const scene = decemberGuild();
    scene.addRole.mockRejectedValueOnce(networkError());
    await expect(assignBirthdayRoles(scene.client, mongo)).rejects.toThrow(
      /1 birthday role change/,
    );
    expect(scene.holders(ROLE)).toEqual(["500002"]);
    await assignBirthdayRoles(scene.client, mongo);
    expect(scene.holders(ROLE)).toEqual(["500001", "500002"]);
  });

  it("repeats only the change that failed", async () => {
    const scene = decemberGuild();
    scene.addRole.mockRejectedValueOnce(networkError());
    await expect(assignBirthdayRoles(scene.client, mongo)).rejects.toThrow();
    scene.addRole.mockClear();
    scene.removeRole.mockClear();
    await assignBirthdayRoles(scene.client, mongo);
    expect(scene.addRole.mock.calls).toEqual([
      [{ user: "500001", role: ROLE }],
    ]);
    expect(scene.removeRole).not.toHaveBeenCalled();
  });

  it("goes by the month in Los Angeles", async () => {
    vi.setSystemTime(new Date("2027-01-01T05:00:00Z")); // still Dec 31 there
    await assignBirthdayRoles(decemberGuild().client, mongo);
    expect(getUserIdsForMonth).toHaveBeenCalledWith(mongo, 12);
  });
});
