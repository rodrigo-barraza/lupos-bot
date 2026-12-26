// ============================================================
// replyTurnScene — one message Lupos answers, and what he is sent
// ============================================================
// Prism, the captioner, Discord's REST lookups and the image-rules store
// are fakes; the prompt, the references and the session are the real code.
// Import it before the module under test: it stands in for what that one
// imports.
// ============================================================

import { afterEach, beforeEach, vi } from "vitest";
import { Collection } from "discord.js";

vi.mock("#root/services/PrismService.ts", () => ({
  default: { generateAgentResponse: vi.fn() },
  conversationIdOf: () => null,
}));
vi.mock("#root/services/AIService.ts", () => ({
  default: {
    captionImages: vi.fn(async () => ({ images: [], imagesMap: new Map() })),
    _getTraceParams: () => ({ traceId: "trace-1" }),
  },
}));
vi.mock("#root/services/DiscordUtilityService.ts", () => ({
  default: {
    retrieveMessageReferenceFromMessage: vi.fn(async () => null),
    retrieveMemberFromGuildById: vi.fn(async () => null),
    getDisplayName: vi.fn(
      async (_message: unknown, id: string) => `name-${id}`,
    ),
  },
}));
vi.mock("#root/services/CensorService.ts", () => ({
  default: { removeFlaggedWords: (text: string) => text },
}));

const PrismService = (await import("#root/services/PrismService.ts")).default;
const DiscordUtilityService = (
  await import("#root/services/DiscordUtilityService.ts")
).default;
const ChannelSessionCache = (
  await import("#root/services/discord/ChannelSessionCache.ts")
).default;

export const BOT_ID = "900000000000000001";
export const ALICE_ID = "800000000000000001";
export const BOB_ID = "800000000000000002";
export const CAROL_ID = "800000000000000003";
export const DAVE_ID = "800000000000000004";
export const GUILD_ID = "600000000000000001";
export const CHANNEL_ID = "500000000000000001";
export const TRIGGER_ID = "700000000000000042";

/** The moment every scene plays at. */
export const NOW = Date.parse("2026-06-15T19:00:00Z");
const HOUR = 60 * 60 * 1000;

export const bot = { id: BOT_ID, username: "Lupos", avatar: "b_bot" };

export function person(id: string, username: string, extra: object = {}) {
  return {
    id,
    username,
    avatar: `a_${username}`,
    createdTimestamp: Date.parse("2020-01-01T20:00:00Z"),
    ...extra,
  };
}
export type Person = ReturnType<typeof person>;

export const alice = person(ALICE_ID, "alice");
export const bob = person(BOB_ID, "bobby");
export const carol = person(CAROL_ID, "carol");
export const dave = person(DAVE_ID, "dave");

export function memberOf(user: Person, extra: object = {}) {
  return { id: user.id, user, displayName: user.username, ...extra };
}

/** What a person's avatar is listed as among the references. */
export const avatarOf = ({ id, username }: Person) =>
  `https://cdn.discordapp.com/avatars/${id}/a_${username}.png?size=512`;

export function said(
  id: string,
  author: object,
  content: string,
  extra: object = {},
) {
  return {
    id,
    author,
    content,
    cleanContent: content,
    createdTimestamp: NOW - HOUR,
    client: { user: bot },
    attachments: new Collection(),
    stickers: new Collection(),
    embeds: [],
    mentions: { users: new Collection(), members: new Collection() },
    reference: null,
    ...extra,
  };
}
type FakeMessage = ReturnType<typeof said>;

export function trigger(content: string, extra: object = {}) {
  return said(TRIGGER_ID, alice, content, {
    createdTimestamp: NOW,
    guildId: GUILD_ID,
    channelId: CHANNEL_ID,
    guild: {
      id: GUILD_ID,
      name: "The Den",
      memberCount: 12,
      premiumSubscriptionCount: 3,
      channels: { cache: { size: 4 } },
      members: { cache: new Collection() },
    },
    channel: { id: CHANNEL_ID, name: "general-chat" },
    ...extra,
  });
}

/** `message` and what came before it, as buildAndGenerateReply takes them. */
export function turn(
  message: FakeMessage,
  { before = [], ...extra }: { before?: FakeMessage[] } & object = {},
) {
  return {
    conversation: [
      { role: "user", content: `<discord-message id="${message.id}">` },
    ],
    memberMentionsCollection: new Collection(),
    messagesEmojisCollection: new Collection(),
    messagesImagesCollection: new Collection(),
    participantsAvatarsCollection: new Collection(),
    participantsCollection: new Collection(),
    participantsMembersCollection: new Collection(),
    participantsUsersCollection: new Collection(),
    queuedDatum: {
      message,
      recentMessages: new Collection(
        [...before, message].map((each) => [each.id, each]),
      ),
    },
    userMentionsCollection: new Collection(),
    localMongo: null,
    session: {
      channelId: CHANNEL_ID,
      piggyback: false,
      representedMessageIds: [message.id],
      cumulativeParticipantUserIds: [],
    },
    ...extra,
  } as never;
}

export function collectionOf<T extends { id: string }>(...items: T[]) {
  return new Collection(items.map((item) => [item.id, item]));
}

export function answers(outcome: object) {
  vi.mocked(PrismService.generateAgentResponse).mockResolvedValue({
    text: "ok",
    images: [],
    toolCalls: [],
    toolResults: [],
    audioRef: null,
    ...outcome,
  } as never);
}

/** The request Prism was sent. */
export function sent() {
  return vi.mocked(PrismService.generateAgentResponse).mock.calls[0][0];
}

export function platformContext() {
  return (sent().agentContext as { platformContext: Record<string, string> })
    .platformContext;
}

/** The lines of the "# …" section of the description that starts so. */
export function section(title: string): string[] | undefined {
  return platformContext()
    .description.split("\n\n")
    .find((block) => block.startsWith(`# ${title}`))
    ?.split("\n");
}

/** The pictures sent with the message being answered. */
export function picturesSent(): string[] {
  const asked = sent().messages.findLast(
    ({ role }: { role: string }) => role === "user",
  );
  return asked?.images ?? [];
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  // Fake timers leave Temporal's clock alone.
  vi.spyOn(Temporal.Now, "instant").mockReturnValue(
    Temporal.Instant.fromEpochMilliseconds(NOW),
  );
  vi.mocked(PrismService.generateAgentResponse).mockReset();
  answers({});
  for (const lookup of [
    DiscordUtilityService.retrieveMessageReferenceFromMessage,
    DiscordUtilityService.retrieveMemberFromGuildById,
  ]) {
    vi.mocked(lookup).mockReset();
    vi.mocked(lookup).mockResolvedValue(null as never);
  }
  ChannelSessionCache.clearAll();
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.mocked(Temporal.Now.instant).mockRestore();
  vi.mocked(console.log).mockRestore();
  vi.mocked(console.warn).mockRestore();
  vi.mocked(console.error).mockRestore();
});
