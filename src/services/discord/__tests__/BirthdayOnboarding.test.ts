// ============================================================
// BirthdayOnboarding.test.ts — who gets the welcome DM, and how often
// ============================================================
// The "before" and "after" copies come out of the real discord.js (never
// logged in), because the trap is what it hands out for a member it had
// not seen: a blank "before" copy that reads as "not onboarded yet".
// ============================================================

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  Client,
  Events,
  GuildMemberFlags,
  Partials,
  PermissionsBitField,
} from "discord.js";
import type { ButtonInteraction, GuildMember } from "discord.js";
import { createFakeDb } from "#root/services/__tests__/support/fakeMongo.ts";

const db = createFakeDb();
vi.mock("#root/services/MongoService.ts", () => ({
  default: { getDb: () => db },
}));

vi.mock("#root/config.ts", () => ({
  default: { GUILD_ID_PRIMARY: "1", ROLE_ID_BIRTHDAY_MONTH: "role" },
}));

const { default: BirthdayOnboarding, buildWelcome } =
  await import("#root/services/discord/BirthdayOnboarding.ts");
const { default: ButtonRouter } =
  await import("#root/services/discord/ButtonRouter.ts");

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

describe("the welcome message", () => {
  const roles = { add: vi.fn(), remove: vi.fn(), cache: new Map() };
  const OPEN = new PermissionsBitField(["ViewChannel", "SendMessages"]);
  let greeting = OPEN;
  const member = { id: "2", user: { username: "member" }, roles };
  const fetch = vi.fn(async (): Promise<object> => member);
  const guild = {
    id: "1",
    name: "Test Guild",
    roles: { everyone: { id: "1" } },
    systemChannel: {
      id: "5",
      permissionsFor: ({ id }: { id: string }) =>
        id === "2" ? greeting : OPEN,
    },
    iconURL: () => "https://cdn.test/icon.png",
    members: {
      cache: new Map(),
      fetch,
    },
  };
  const client = {
    guilds: { cache: new Map([["1", guild]]) },
  } as unknown as Client;

  type Welcome = ReturnType<typeof buildWelcome>;
  const read = ({ embeds, components }: Welcome) => {
    const [menuRow, buttonRow] = components.map((row) => row.toJSON());
    const [menu] = menuRow.components as { options: { default: boolean }[] }[];
    return {
      asks: embeds[0].toJSON().fields![0].name,
      picked: menu.options.findIndex((option) => option.default) + 1,
      buttons: buttonRow.components as { label: string; url?: string }[],
    };
  };

  /** What the message says after this press of a button or menu choice. */
  async function answer(customId: string, values?: string[]) {
    const update = vi.fn(async (_welcome: Welcome) => {});
    const user = { id: "2", username: "member" };
    const interaction = { customId, values, user, update };
    const press = interaction as unknown as ButtonInteraction;
    expect(await ButtonRouter.dispatch(client, press)).toBe(true);
    expect(update).toHaveBeenCalledTimes(1);
    return read(update.mock.calls[0][0]);
  }

  it("asks for a month, and leads to the server", () => {
    const { asks, picked, buttons } = read(
      buildWelcome(guild as never, member as never),
    );
    expect(asks).toBe("What month is your birthday?");
    expect(picked).toBe(0);
    expect(buttons.map(({ label }) => label)).toEqual([
      "Say hello in the server",
      "No thanks",
    ]);
    expect(buttons[0].url).toBe("https://discord.com/channels/1/5");
  });

  it("leads to the server where newcomers cannot write in that channel", () => {
    greeting = new PermissionsBitField("ViewChannel");
    const { buttons } = read(buildWelcome(guild as never, member as never));
    greeting = OPEN;
    expect(buttons[0].url).toBe("https://discord.com/channels/1");
  });

  it.each([
    ["the menu", "birthday-pick", ["12"]],
    ["a button of an older message", "birthday-month-12", undefined],
  ])("keeps the month picked from %s", async (_name, id, values) => {
    roles.add.mockClear();
    const { asks, picked, buttons } = await answer(id, values);
    expect(asks).toContain("December");
    expect(picked).toBe(12);
    expect(buttons).toHaveLength(1);
    expect(db.collection("UserBirthdays").documents).toMatchObject([
      { userId: "2", month: "December", monthNumber: 12 },
    ]);
    expect(roles.add).toHaveBeenCalledWith("role");
  });

  it("leads someone it cannot find to the server", async () => {
    fetch.mockRejectedValue(new Error("Unknown Member"));
    const { buttons } = await answer("birthday-no-thanks");
    fetch.mockResolvedValue(member);
    expect(buttons[0].url).toBe("https://discord.com/channels/1");
  });

  it("asks Discord who may write there after a no from someone not cached", async () => {
    greeting = new PermissionsBitField("ViewChannel");
    const { buttons } = await answer("birthday-no-thanks");
    greeting = OPEN;
    expect(fetch).toHaveBeenCalledWith("2");
    expect(buttons[0].url).toBe("https://discord.com/channels/1");
  });

  it("remembers a no, and leaves the menu for later", async () => {
    const { asks, buttons } = await answer("birthday-no-thanks");
    expect(asks).toBe("No birthday, then");
    expect(buttons).toHaveLength(1);
    expect(db.collection("WelcomeMessages").documents).toMatchObject([
      { _id: "2", declinedAt: new Date(NOW) },
    ]);
    expect(db.collection("UserBirthdays").documents).toEqual([]);
  });
});
