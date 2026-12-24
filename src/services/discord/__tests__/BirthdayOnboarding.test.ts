// ============================================================
// BirthdayOnboarding.test.ts — who gets the welcome DM, and how often
// ============================================================
// The "before" and "after" copies come out of the real discord.js (never
// logged in), because the trap is what it hands out for a member it had
// not seen: a blank "before" copy that reads as "not onboarded yet".
// ============================================================

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Client, Events, GuildMemberFlags, Partials } from "discord.js";
import type { GuildMember } from "discord.js";
import { createFakeDb } from "#root/services/__tests__/support/fakeMongo.ts";

const db = createFakeDb();
vi.mock("#root/services/MongoService.ts", () => ({
  default: { getDb: () => db },
}));

const { default: BirthdayOnboarding } =
  await import("#root/services/discord/BirthdayOnboarding.ts");

const HOUR = 60 * 60_000;
const NOW = Date.parse("2026-12-24T10:00:00Z");
const STARTED = GuildMemberFlags.StartedOnboarding;
const COMPLETED = GuildMemberFlags.CompletedOnboarding;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  db.reset();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A real client that hears about one member, one gateway update at a time. */
function makeGateway(joinedMsAgo: number) {
  const client = new Client({ intents: [], partials: [Partials.GuildMember] });
  const internals = client as unknown as {
    guilds: { _add: (data: object) => void };
    actions: {
      GuildMemberUpdate: { handle: (data: object, shard: object) => void };
    };
  };
  Object.assign(client, { user: { id: "lupos" } });
  internals.guilds._add({ id: "1", name: "Test Guild", unavailable: false });
  let seen: [GuildMember, GuildMember] | undefined;
  client.on(Events.GuildMemberUpdate, (before, after) => {
    seen = [before as GuildMember, after];
  });
  const update = (flags: number, nick: string | null = null) => {
    seen = undefined;
    internals.actions.GuildMemberUpdate.handle(
      {
        guild_id: "1",
        user: { id: "2", username: "member" },
        roles: [],
        nick,
        joined_at: new Date(NOW - joinedMsAgo).toISOString(),
        flags,
      },
      { status: 0 },
    );
    return seen!;
  };
  return { update };
}

describe("hasJustFinished", () => {
  it("is false for a long-time member seen for the first time", () => {
    const [before, after] = makeGateway(445 * 24 * HOUR).update(
      COMPLETED,
      "new nick",
    );
    expect(before.partial).toBe(true);
    expect(before.flags.bitfield).toBe(0);
    expect(BirthdayOnboarding.hasJustFinished(before, after)).toBe(false);
  });

  it("is true when the flag appears, and only then", () => {
    const { update } = makeGateway(HOUR);
    update(STARTED);
    expect(
      BirthdayOnboarding.hasJustFinished(...update(STARTED | COMPLETED)),
    ).toBe(true);
    expect(
      BirthdayOnboarding.hasJustFinished(
        ...update(STARTED | COMPLETED, "nick"),
      ),
    ).toBe(false);
  });

  it("is true for a newcomer who joined and finished before being seen", () => {
    expect(
      BirthdayOnboarding.hasJustFinished(
        ...makeGateway(HOUR).update(COMPLETED),
      ),
    ).toBe(true);
  });
});

describe("sendBirthdayPrompt", () => {
  const client = { guilds: { cache: new Map() } } as unknown as Client;

  function makeMember({
    id = "2",
    joinedMsAgo = HOUR,
    flags = COMPLETED as number,
    send = vi.fn().mockResolvedValue(undefined),
  } = {}) {
    const member = {
      id,
      user: { id, username: "member", bot: false },
      joinedTimestamp: NOW - joinedMsAgo,
      flags: { bitfield: flags },
      send,
    };
    return { member: member as unknown as GuildMember, send };
  }

  it("welcomes a new member once, ever", async () => {
    const { member, send } = makeMember();
    await BirthdayOnboarding.sendBirthdayPrompt(client, member);
    await BirthdayOnboarding.sendBirthdayPrompt(client, member);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("does not ask a member who left and came back", async () => {
    const { member, send } = makeMember({
      flags: COMPLETED | GuildMemberFlags.DidRejoin,
    });
    await BirthdayOnboarding.sendBirthdayPrompt(client, member);
    expect(send).not.toHaveBeenCalled();
  });

  it("does not welcome someone who joined long ago", async () => {
    const { member, send } = makeMember({ joinedMsAgo: 445 * 24 * HOUR });
    await BirthdayOnboarding.sendBirthdayPrompt(client, member);
    expect(send).not.toHaveBeenCalled();
  });

  it("does not ask someone who already answered", async () => {
    await db
      .collection("UserBirthdays")
      .insertOne({ userId: "2", monthNumber: 3 });
    const { member, send } = makeMember();
    await BirthdayOnboarding.sendBirthdayPrompt(client, member);
    expect(send).not.toHaveBeenCalled();
  });

  it("sends nothing it could not note down", async () => {
    vi.spyOn(db.collection("WelcomeMessages"), "insertOne").mockRejectedValue(
      new Error("mongo down"),
    );
    const { member, send } = makeMember();
    await BirthdayOnboarding.sendBirthdayPrompt(client, member);
    expect(send).not.toHaveBeenCalled();
  });
});
