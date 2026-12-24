// ============================================================
// MemberHandlers.test.ts — what a join and a member update set off
// ============================================================
// The handlers are taken from where DiscordService registers them.
// ============================================================

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { GuildMemberFlags } from "discord.js";
import type { GuildMember } from "discord.js";

type Handler = (
  client: unknown,
  mongo: unknown,
  ...members: GuildMember[]
) => Promise<void>;
const handlers = vi.hoisted(() => new Map<string, unknown>());
const kickIfTooNew = vi.hoisted(() => vi.fn());
const refreshRolePicker = vi.hoisted(() => vi.fn());
const applyOnJoin = vi.hoisted(() => vi.fn());

vi.mock("hex-color-to-color-name", () => ({
  GetColorName: (hex: string) => hex,
}));
vi.mock("#root/config.ts", () => ({ default: { GUILD_ID_PRIMARY: "1" } }));
vi.mock("#root/wrappers/DiscordWrapper.ts", () => ({
  default: { createClient: () => ({}), getClient: vi.fn(), clients: [] },
}));
vi.mock("#root/services/MongoService.ts", () => ({
  default: { createClient: vi.fn(), getClient: () => ({}) },
}));
vi.mock("#root/services/BotSettingsService.ts", () => ({
  default: { get: () => [], initialize: vi.fn() },
}));
vi.mock("#root/services/DiscordUtilityService.ts", () => ({
  default: new Proxy(
    {},
    {
      get:
        (_target, event: string) =>
        (_client: unknown, ...args: unknown[]) =>
          handlers.set(event, args.at(-1)),
    },
  ),
}));
vi.mock("#root/services/AccountGuardService.ts", () => ({
  kickIfTooNew,
  kickIfForbiddenCombo: vi.fn().mockResolvedValue(false),
}));
vi.mock("#root/services/discord/RolePicker.ts", () => ({
  generateRolesEmbedMessage: refreshRolePicker,
}));
vi.mock("#root/formatters/LogFormatter.ts", () => ({
  default: new Proxy({}, { get: () => () => [] }),
}));
vi.mock("#root/jobs/scheduled/PermanentTimeOutJob.ts", () => ({
  default: { applyOnJoin },
}));
vi.mock("#root/services/AIService.ts", () => ({ default: {} }));
vi.mock("#root/services/PrismService.ts", () => ({ default: {} }));
vi.mock("#root/services/ScraperService.ts", () => ({ default: {} }));
vi.mock("#root/services/YouTubeService.ts", () => ({ default: {} }));

const { default: DiscordService } =
  await import("#root/services/DiscordService.ts");
const { default: BirthdayOnboarding } =
  await import("#root/services/discord/BirthdayOnboarding.ts");
await DiscordService.initializeBotLupos();

const HOUR = 60 * 60_000;
const client = { user: { id: "lupos" } };
let sendBirthdayPrompt: ReturnType<typeof vi.spyOn>;
let syncExistingBirthday: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  sendBirthdayPrompt = vi
    .spyOn(BirthdayOnboarding, "sendBirthdayPrompt")
    .mockResolvedValue(undefined);
  syncExistingBirthday = vi
    .spyOn(BirthdayOnboarding, "syncExistingBirthday")
    .mockResolvedValue(undefined);
  kickIfTooNew.mockReset().mockResolvedValue(false);
  refreshRolePicker.mockReset().mockResolvedValue(undefined);
  applyOnJoin.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function makeMember({
  partial = false,
  finished = true,
  joinedMsAgo = HOUR,
} = {}) {
  const member = {
    id: "2",
    partial,
    user: { id: "2", username: "member" },
    joinedTimestamp: partial ? null : Date.now() - joinedMsAgo,
    flags: { bitfield: finished ? GuildMemberFlags.CompletedOnboarding : 0 },
    guild: { id: "1", members: { fetch: async () => member } },
  };
  return member as unknown as GuildMember;
}

function update(before: GuildMember, after: GuildMember) {
  const handler = handlers.get("onEventGuildMemberUpdate") as Handler;
  return handler(client, {}, before, after);
}

describe("member update", () => {
  it("welcomes a member who just finished onboarding", async () => {
    const after = makeMember();
    await update(makeMember({ finished: false }), after);
    expect(refreshRolePicker).toHaveBeenCalledTimes(1);
    expect(sendBirthdayPrompt).toHaveBeenCalledExactlyOnceWith(client, after);
  });

  it("checks a long-time member seen for the first time, without a welcome", async () => {
    await update(
      makeMember({ partial: true, finished: false }),
      makeMember({ joinedMsAgo: 445 * 24 * HOUR }),
    );
    expect(kickIfTooNew).toHaveBeenCalledTimes(1);
    expect(refreshRolePicker).not.toHaveBeenCalled();
    expect(sendBirthdayPrompt).not.toHaveBeenCalled();
  });

  it("does nothing more for a member it knew as onboarded", async () => {
    await update(makeMember(), makeMember());
    expect(kickIfTooNew).not.toHaveBeenCalled();
    expect(sendBirthdayPrompt).not.toHaveBeenCalled();
  });

  it("still checks and welcomes when the role picker cannot be refreshed", async () => {
    refreshRolePicker.mockRejectedValue(new Error("no network"));
    await update(makeMember({ finished: false }), makeMember());
    expect(kickIfTooNew).toHaveBeenCalledTimes(1);
    expect(sendBirthdayPrompt).toHaveBeenCalledTimes(1);
  });

  it("does not welcome someone it kicks", async () => {
    kickIfTooNew.mockResolvedValue(true);
    await update(makeMember({ finished: false }), makeMember());
    expect(sendBirthdayPrompt).not.toHaveBeenCalled();
  });
});

describe("member join", () => {
  it("re-applies a permanent timeout and the birthday role", async () => {
    const member = makeMember();
    await (handlers.get("onEventGuildMemberAdd") as Handler)(
      client,
      {},
      member,
    );
    expect(applyOnJoin).toHaveBeenCalledExactlyOnceWith(client, member);
    expect(syncExistingBirthday).toHaveBeenCalledTimes(1);
  });
});
