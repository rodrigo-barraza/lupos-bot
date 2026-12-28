// ============================================================
// lookScene — a server, its members and what is kept of their looks
// ============================================================
// Mongo is the in-memory fake, the model a mock that finds nothing wrong
// until a test says otherwise. Import it before the module under test: it
// stands in for what that one imports.
// ============================================================

import { afterEach, beforeEach, vi } from "vitest";
import { PermissionFlagsBits } from "discord.js";

import {
  asClient,
  CHANNEL_ID,
  conversationBody,
  GUILD_ID,
  makeChannel,
  makeClient,
  makeGuild,
  makeMember,
  makeMessage,
  MEMBER_FLAGS,
} from "#root/services/__tests__/support/fakeDiscord.ts";
import {
  createFakeDb,
  type FakeCollection,
} from "#root/services/__tests__/support/fakeMongo.ts";
import DiscordState from "#root/services/discord/DiscordState.ts";
import type { LookTrait, PersonLook } from "#root/services/looks/LookRecord.ts";
import { openLookTurn } from "#root/services/looks/LookTurns.ts";

const db = vi.hoisted(() => ({ current: null as unknown }));
const askAboutLooks = vi.hoisted(() => vi.fn());

vi.mock("#root/services/MongoService.ts", () => ({
  default: {
    getDb: () => db.current,
    getClient: () => ({ db: () => db.current }),
  },
}));
vi.mock("#root/services/looks/LookQuestion.ts", () => ({ askAboutLooks }));
vi.mock("#root/services/CensorService.ts", () => ({
  default: {
    containsFlaggedWords: (text: string) => /slurword/i.test(text),
  },
}));

const { forgetDeletedMessage } =
  await import("#root/services/discord/DeletedMessageLogger.ts");
const { withdrawMessages } = await import("#root/services/looks/LookUpkeep.ts");

export { askAboutLooks };
export {
  CHANNEL_ID,
  GUILD_ID,
} from "#root/services/__tests__/support/fakeDiscord.ts";

export const VESPER = "300000000000000001";
export const YAMZ = "300000000000000002";
export const MARIN = "300000000000000003";
export const MOD = "300000000000000004";
export const NOW = Date.parse("2026-11-01T12:00:00Z");
export const DAY = 24 * 60 * 60 * 1000;

let fakeDb: ReturnType<typeof createFakeDb>;

export const kept = (name: string): FakeCollection => fakeDb.collection(name);

/** What is kept of somebody's look, or undefined. */
export const lookOf = (userId: string) =>
  kept("PersonLooks").documents.find(
    (document) => document.userId === userId,
  ) as unknown as PersonLook | undefined;

export function trait(overrides: Partial<LookTrait> = {}): LookTrait {
  return {
    part: "hair",
    text: "a green mohawk",
    effect: "adds",
    origin: "member",
    by: YAMZ,
    held: false,
    invented: false,
    sources: [],
    setAt: new Date(NOW - DAY),
    lastSeenAt: new Date(NOW - DAY),
    ...overrides,
  };
}

export function keepLook(
  userId: string,
  overrides: Partial<PersonLook> = {},
): void {
  kept("PersonLooks").documents.push({
    guildId: GUILD_ID,
    userId,
    revision: 1,
    traits: [],
    blocked: [],
    photo: null,
    locked: false,
    off: null,
    erasedAt: null,
    ...overrides,
  });
}

const messageIdOf = (userId: string, number: number) =>
  `4${String(number).padStart(16, "0")}${userId.at(-1)}`;

/** Ids of the messages each member posted, "say(userId, 3)" being a third. */
export const say = messageIdOf;

/** #general, open to everyone unless `isPublic` says otherwise. */
export function server({ isPublic = true } = {}) {
  const people = [
    makeMember({ id: VESPER, username: "Vesper" }),
    makeMember({ id: YAMZ, username: "Yamz" }),
    makeMember({ id: MARIN, username: "Marin" }),
    makeMember({
      id: MOD,
      username: "Mod",
      guildFlags: [PermissionFlagsBits.ManageMessages],
    }),
  ];
  const channel = makeChannel({
    grants: {
      ...Object.fromEntries(people.map(({ id }) => [id, MEMBER_FLAGS])),
      "300000000000000099": MEMBER_FLAGS,
      ...(isPublic && { [GUILD_ID]: MEMBER_FLAGS }),
    },
    messages: people.flatMap(({ id }) =>
      Array.from({ length: 9 }, (_, number) =>
        makeMessage(messageIdOf(id, number), { authorId: id }),
      ),
    ),
  });
  const guild = makeGuild({ channels: [channel], members: people });
  return { client: asClient(makeClient([guild])), guild, channel };
}

/** Discord tells that these messages were deleted. */
export async function deleteMessages(...ids: string[]): Promise<void> {
  for (const id of ids) forgetDeletedMessage(CHANNEL_ID, id);
  await withdrawMessages(ids);
}

/**
 * He starts answering a member's message, which `words` are the text of;
 * the follow-ups are what they add while he does.
 */
export function startTurn(
  userId: string,
  number = 1,
  words = "",
  followUps: { id: string; content: string }[] = [],
): void {
  const message = { id: messageIdOf(userId, number), content: words };
  openLookTurn(message as never, () => followUps as never);
}

/** What tools-service sends when `userId` asks for it in their message. */
export const askedBy = (
  userId: string,
  extra: Record<string, unknown> = {},
  number = 1,
) =>
  conversationBody({
    requesterUserId: userId,
    sourceMessageId: messageIdOf(userId, number),
    ...extra,
  });

beforeEach(() => {
  DiscordState.cancelledMessageIds.clear();
  fakeDb = createFakeDb();
  db.current = fakeDb;
  kept("PersonLooks").uniqueIndexes.push(["guildId", "userId"]);
  askAboutLooks.mockReset().mockResolvedValue({ problem: "none" });
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
