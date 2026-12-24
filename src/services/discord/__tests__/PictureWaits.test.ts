// How long an answer waits for the words of a picture he is shown: once,
// briefly, however many steps of the turn ask for them. Runs the real
// extraction, prompt and caption code; only the vision model is a fake,
// and it never answers.

vi.mock("#root/utilities/GuardedFetch.ts", async (original) => ({
  ...(await original<typeof import("#root/utilities/GuardedFetch.ts")>()),
  guardedFetch: vi.fn(
    async (url: string) =>
      new Response(`bytes of ${url}`, {
        headers: { "content-type": "image/png" },
      }),
  ),
}));
vi.mock("#root/services/PrismService.ts", () => ({
  default: {
    captionImage: vi.fn(() => new Promise(() => {})),
    generateAgentResponse: vi.fn(),
  },
  conversationIdOf: () => null,
}));
vi.mock("#root/services/DiscordUtilityService.ts", () => ({
  default: {
    extractImageUrlsFromMessage: vi.fn(
      async (message: { attachments: Map<string, { url: string }> }) =>
        [...message.attachments.values()].map(({ url }) => url),
    ),
    extractAudioUrlsFromMessage: vi.fn(async () => []),
    getUsernameNoSpaces: () => "someone",
    getDisplayName: vi.fn(async () => "Someone"),
    retrieveMemberFromGuildById: vi.fn(async () => null),
  },
}));
vi.mock("#root/services/CensorService.ts", () => ({
  default: { removeFlaggedWords: (text: string) => text },
}));
vi.mock("#root/formatters/LogFormatter.ts", () => ({
  default: new Proxy({}, { get: () => () => [] }),
}));

const { Collection } = await import("discord.js");
const PrismService = (await import("#root/services/PrismService.ts")).default;
const { extractContentFromMessages } =
  await import("../ConversationExtractor.ts");
const { buildAndGenerateReply } = await import("../PromptBuilder.ts");

const BOT_ID = "900000000000000001";
const ASKER_ID = "800000000000000001";
const CDN = "https://cdn.discordapp.com/attachments/1";

let nextId = 700000000000000001n;

function fakeMessage(
  authorId: string,
  content: string,
  { picture, repliesTo }: { picture?: string; repliesTo?: string } = {},
) {
  const id = String(nextId++);
  return {
    id,
    content,
    cleanContent: content,
    client: { user: { id: BOT_ID, username: "Lupos" } },
    guild: {
      id: "600000000000000001",
      name: "Guild",
      memberCount: 3,
      channels: { cache: { size: 1 } },
      members: { cache: new Collection() },
    },
    guildId: "600000000000000001",
    channelId: "500000000000000001",
    channel: {
      id: "500000000000000001",
      name: "general-chat",
      messages: { cache: new Collection() },
    },
    createdTimestamp: Date.now(),
    editedTimestamp: null,
    author: {
      id: authorId,
      username: `user${authorId.slice(-2)}`,
      createdTimestamp: Date.parse("2020-01-01T00:00:00Z"),
    },
    member: null,
    attachments: new Collection(
      picture
        ? [["0", { url: picture, name: "pic.png", contentType: "image/png" }]]
        : [],
    ),
    stickers: new Collection(),
    embeds: [],
    reactions: { cache: new Collection() },
    mentions: {
      users: new Collection(),
      members: new Collection(),
      repliedUser: null,
    },
    reference: repliesTo ? { messageId: repliesTo } : null,
  };
}

const localMongo = {
  db: () => ({
    collection: () => ({
      findOne: async () => null,
      find: () => ({ toArray: async () => [] }),
    }),
  }),
} as never;

beforeEach(() => {
  vi.useFakeTimers();
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
  vi.mocked(PrismService.generateAgentResponse).mockResolvedValue({
    text: "ok",
    images: [],
    toolCalls: [],
    toolResults: [],
    audioRef: null,
  } as never);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("a reply to his own drawing waits once, briefly, for words it does not need", async () => {
  const sketch = fakeMessage(BOT_ID, "", { picture: `${CDN}/sketch.png` });
  const drawing = fakeMessage(BOT_ID, "there you go", {
    picture: `${CDN}/drawing.png`,
    repliesTo: sketch.id,
  });
  const trigger = fakeMessage(ASKER_ID, "lupos add a hat <:hat:1234567890>", {
    repliesTo: drawing.id,
  });
  const recentMessages = new Collection(
    [sketch, drawing, trigger].map((message) => [message.id, message]),
  );
  const queuedDatum = { message: trigger, recentMessages } as never;

  const startedAt = Date.now();
  const answered = (async () => {
    const extracted = await extractContentFromMessages(
      queuedDatum,
      localMongo,
      { windowSize: 50 },
    );
    await buildAndGenerateReply({
      ...extracted,
      queuedDatum,
      localMongo,
    } as never);
    return Date.now() - startedAt;
  })();
  await vi.runAllTimersAsync();
  expect(await answered).toBeLessThan(1_600);

  const [{ messages }] = vi.mocked(PrismService.generateAgentResponse).mock
    .calls[0];
  const asked = messages.findLast(
    ({ role }: { role: string }) => role === "user",
  );
  expect(asked.images).toEqual([
    `${CDN}/drawing.png`,
    `${CDN}/sketch.png`,
    "https://cdn.discordapp.com/emojis/1234567890.png",
  ]);
  // Each picture is described for the next time, once.
  expect(PrismService.captionImage).toHaveBeenCalledTimes(3);
});
