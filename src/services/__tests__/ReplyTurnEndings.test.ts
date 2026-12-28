// How a turn ends other than by posting its words, and what one that does
// post leaves behind: driven through processMessage and the real queue.

import type { Message } from "discord.js";

const conversation = vi.hoisted(() => ({
  extract: vi.fn(),
  generate: vi.fn(),
}));
const tracker = vi.hoisted(() => ({
  finishSuccess: vi.fn(),
  finishError: vi.fn(),
  finishCancelled: vi.fn(),
}));
const current = vi.hoisted(() => ({ clearTraceId: vi.fn() }));
const confirmReaction = vi.hoisted(() => vi.fn());
const keepRules = vi.hoisted(() => vi.fn(async () => {}));
const post = vi.hoisted(() => vi.fn());
const lookReceiptFor = vi.hoisted(() => vi.fn());
const noticeLooks = vi.hoisted(() => vi.fn(async () => {}));
const recordDrawingCast = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("#root/config.ts", () => ({
  default: { CHANNEL_IDS_JUKEBOX: [], GUILD_ID_GROBBULUS: "404" },
}));
vi.mock("#root/wrappers/DiscordWrapper.ts", () => ({
  default: { getClient: vi.fn(), clients: [] },
  isMessageContentWithheld: () => false,
}));
vi.mock("#root/services/BotSettingsService.ts", () => ({
  default: { get: () => [] },
}));
vi.mock("#root/services/CensorService.ts", () => ({
  default: { containsFlaggedWords: () => false },
}));
vi.mock("#root/services/MongoService.ts", () => ({
  default: { getClient: () => null },
}));
vi.mock("#root/services/DiscordUtilityService.ts", () => ({
  default: {
    clearTypingInterval: vi.fn(),
    setUserActivity: vi.fn(),
    sendMessageInChunks: post,
  },
}));
vi.mock("#root/services/AIService.ts", () => ({
  default: { generateTextDetermineHowManyMessagesToFetch: async () => 20 },
}));
vi.mock("#root/services/CurrentService.ts", () => ({
  default: {
    setUser: vi.fn(),
    setMessage: vi.fn(),
    setStartTime: vi.fn(),
    setEndTime: vi.fn(),
    setTraceId: vi.fn(),
    getTraceId: () => null,
    clearTraceId: current.clearTraceId,
  },
}));
vi.mock("#root/services/discord/AgentStatusTracker.ts", () => ({
  AgentStatusTracker: class {
    static failUnfinished = vi.fn();
    finishSuccess = tracker.finishSuccess;
    finishError = tracker.finishError;
    finishCancelled = tracker.finishCancelled;
  },
}));
vi.mock("#root/services/discord/Addressee.ts", () => ({
  mentionsBot: () => true,
  resolveAddressing: async () => "mention",
}));
vi.mock("#root/services/discord/ConversationExtractor.ts", () => ({
  extractContentFromMessages: conversation.extract,
}));
vi.mock("#root/services/discord/PromptBuilder.ts", () => ({
  buildAndGenerateReply: conversation.generate,
  prefetchRepliedImageCaption: vi.fn(),
}));
vi.mock("#root/services/discord/ReplyPreparation.ts", () => ({
  prepareReply: async (_client: unknown, _mongo: unknown, message: Message) =>
    new Map([[message.id, message]]),
}));
vi.mock("#root/services/discord/ReplyHistory.ts", () => ({
  heldHistory: () => new Map(),
  catchUp: vi.fn(),
}));
vi.mock("#root/services/discord/ReactionOnlyReply.ts", () => ({
  confirmReactionOnly: confirmReaction,
}));
vi.mock("#root/services/discord/ImageRules.ts", () => ({
  recordImageRules: keepRules,
}));
vi.mock("#root/services/looks/LookReceipt.ts", () => ({
  lookReceiptFor,
  withoutReceipts: (text: string) => text,
}));
vi.mock("#root/services/looks/LookNoticing.ts", () => ({ noticeLooks }));
vi.mock("#root/services/looks/DrawingCasts.ts", () => ({ recordDrawingCast }));
vi.mock("#root/services/YouTubeService.ts", () => ({ default: {} }));
vi.mock("#root/services/discord/ReactionHighlights.ts", () => ({
  default: {},
}));
vi.mock("#root/services/discord/DeletedThreadWatch.ts", () => ({
  default: {},
}));

const { processMessage } = await import("../discord/IncomingMessages.ts");
const { default: DiscordState } = await import("../discord/DiscordState.ts");
const { default: ChannelSessionCache } =
  await import("../discord/ChannelSessionCache.ts");
const { noteLookAttempt } = await import("../looks/LookTurns.ts");
const { FAILURE_LINE } = await import("../discord/ReplyQueue.ts");

const CHANNEL_ID = "6";
const client = { user: { id: "1" } };
const insertOne = vi.fn();
const localMongo = {
  db: () => ({ collection: () => ({ insertOne }) }),
} as never;
let nextId = 100;

function fakeMessage() {
  const everyone = { id: "everyone" };
  return {
    id: String(nextId++),
    content: "lupos, look",
    cleanContent: "lupos, look",
    guildId: "7",
    channelId: CHANNEL_ID,
    createdAt: new Date(),
    createdTimestamp: Date.now(),
    author: { id: "2", username: "ana", bot: false },
    member: {
      roles: { cache: { some: () => false } },
      displayName: "Ana",
      user: { id: "2", username: "ana" },
    },
    guild: { id: "7", name: "Whitemane", roles: { everyone } },
    client,
    channel: {
      id: CHANNEL_ID,
      type: 0,
      name: "general",
      guild: { roles: { everyone } },
      isDMBased: () => false,
      isThread: () => false,
      permissionsFor: () => ({ has: () => false }),
    },
    mentions: { has: () => true },
    reference: null,
    attachments: new Map(),
    stickers: new Map(),
    reply: vi.fn(async () => {}),
    react: vi.fn(),
    fetch: vi.fn(async () => {}),
  };
}

const reply = (overrides: Record<string, unknown> = {}) => ({
  generatedText: "here",
  image: null,
  audioRef: null,
  videoUrl: null,
  imageUrl: null,
  ...overrides,
});

const answer = async (message = fakeMessage()) => {
  const mongoClients = { mongo: localMongo, localMongo };
  await processMessage(
    client as never,
    mongoClients,
    message as never,
    "CREATE",
  );
  return message;
};

const logged = (method: "log" | "warn" | "error") =>
  vi.mocked(console[method]).mock.calls.map(([line]) => String(line));

let invalidate: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  invalidate = vi.spyOn(ChannelSessionCache, "invalidate");
  const { agentTurnRateLimiter } =
    await import("../discord/AgentTurnRateLimiter.ts");
  agentTurnRateLimiter.reset();
  conversation.extract.mockReset().mockResolvedValue({
    conversation: [{ role: "user", content: "look" }],
    representedMessageIds: [],
    participantsCollection: new Map(),
    memberMentionsCollection: new Map(),
  });
  conversation.generate.mockReset().mockResolvedValue(reply());
  confirmReaction.mockReset();
  post.mockReset().mockResolvedValue({ sentMessages: [] });
  lookReceiptFor.mockReset().mockResolvedValue(null);
  for (const mock of [
    ...Object.values(tracker),
    current.clearTraceId,
    keepRules,
    noticeLooks,
    recordDrawingCast,
    insertOne,
  ]) {
    mock.mockClear();
  }
});

afterEach(() => vi.restoreAllMocks());

describe("a message deleted while its answer is made", () => {
  it("before the turn starts: nothing is read", async () => {
    const message = fakeMessage();
    DiscordState.markCancelled(message.id);
    await answer(message);
    expect(conversation.extract).not.toHaveBeenCalled();
    expect(tracker.finishCancelled).not.toHaveBeenCalled();
    expect(current.clearTraceId).not.toHaveBeenCalled();
    expect(logged("log")).toContain(
      `🗑️ [DiscordService] Message ${message.id} was deleted before processing started, skipping.`,
    );
  });

  it("while the history is read: nothing is generated", async () => {
    const message = fakeMessage();
    const extracted = await conversation.extract();
    conversation.extract.mockImplementation(async () => {
      DiscordState.markCancelled(message.id);
      return extracted;
    });
    await answer(message);
    expect(conversation.generate).not.toHaveBeenCalled();
    expect(tracker.finishCancelled).toHaveBeenCalledOnce();
    expect(current.clearTraceId).toHaveBeenCalledOnce();
    expect(invalidate).not.toHaveBeenCalled();
    expect(message.reply).not.toHaveBeenCalled();
  });

  it("while the reply is generated: nothing is posted, not even a failure", async () => {
    const message = fakeMessage();
    conversation.generate.mockImplementation(async () => {
      DiscordState.markCancelled(message.id);
      return reply({ generatedText: null });
    });
    await answer(message);
    expect(post).not.toHaveBeenCalled();
    expect(message.reply).not.toHaveBeenCalled();
    expect(invalidate).toHaveBeenCalledExactlyOnceWith(CHANNEL_ID);
    expect(tracker.finishCancelled).toHaveBeenCalledOnce();
    expect(current.clearTraceId).not.toHaveBeenCalled();
  });
});

describe("a reaction that is the whole answer", () => {
  it.each(["reacted", "fallback-reply"])(
    "counts as an answer when the member can see it (%s)",
    async (outcome) => {
      conversation.generate.mockResolvedValue(
        reply({ generatedText: null, reactionOnly: true }),
      );
      confirmReaction.mockResolvedValue(outcome);
      await answer();
      expect(tracker.finishSuccess).toHaveBeenCalledOnce();
      expect(insertOne).toHaveBeenCalledOnce();
      expect(post).not.toHaveBeenCalled();
      expect(current.clearTraceId).toHaveBeenCalledOnce();
      expect(logged("warn")).toHaveLength(outcome === "reacted" ? 0 : 1);
    },
  );

  it("counts for nothing when it cannot be seen", async () => {
    conversation.generate.mockResolvedValue(
      reply({ generatedText: null, reactionOnly: true }),
    );
    confirmReaction.mockResolvedValue("deleted");
    await answer();
    expect(tracker.finishSuccess).not.toHaveBeenCalled();
    expect(tracker.finishCancelled).toHaveBeenCalledOnce();
    expect(insertOne).not.toHaveBeenCalled();
  });

  it("is marked as failed when the check itself fails", async () => {
    conversation.generate.mockResolvedValue(
      reply({ generatedText: null, reactionOnly: true }),
    );
    confirmReaction.mockRejectedValue(new Error("no permission"));
    const message = await answer();
    expect(tracker.finishError).toHaveBeenCalledOnce();
    expect(tracker.finishCancelled).toHaveBeenCalledOnce();
    expect(message.reply).not.toHaveBeenCalled();
  });
});

describe("a turn with nothing to post", () => {
  it("says so, and logs who asked and where", async () => {
    conversation.generate.mockResolvedValue(reply({ generatedText: null }));
    const message = await answer();
    expect(message.reply).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ content: FAILURE_LINE }),
    );
    expect(tracker.finishError).toHaveBeenCalledOnce();
    expect(invalidate).toHaveBeenCalledExactlyOnceWith(CHANNEL_ID);
    const lines = logged("error")[0].split("\n");
    expect(lines).toHaveLength(5);
    expect(lines[0]).toBe(
      "❌ [DiscordService:replyMessage] NO RESPONSE GENERATED",
    );
    expect(lines[1]).toMatch(/^Member: .*ana/);
    expect(lines[2]).toMatch(/^Guild: .*Whitemane/);
    expect(lines[3]).toMatch(/^Channel: .*general/);
    expect(lines[4]).toMatch(
      new RegExp(`^URL: https://discord\\.com/channels/7/6/${message.id}$`),
    );
  });
});

describe("a reply that is posted", () => {
  it("drops its session when the message it answers is gone", async () => {
    const { DiscordAPIError } = await import("discord.js");
    const gone = Object.assign(Object.create(DiscordAPIError.prototype), {
      code: 10008,
      message: "Unknown Message",
    });
    post.mockRejectedValue(gone);
    const message = await answer();
    expect(message.reply).not.toHaveBeenCalled();
    expect(invalidate).toHaveBeenCalledExactlyOnceWith(CHANNEL_ID);
    expect(tracker.finishError).toHaveBeenCalledOnce();
    expect(tracker.finishSuccess).not.toHaveBeenCalled();
    expect(insertOne).not.toHaveBeenCalled();
    const lines = logged("warn")
      .find((line) => line.includes("MESSAGE GONE"))!
      .split("\n");
    expect(lines).toHaveLength(5);
    expect(lines[1]).toMatch(/^ {4}Member: /);
    expect(lines[4]).toMatch(/^ {4}URL: /);
  });

  it("is posted as generated, and its pictures are remembered", async () => {
    const image = Buffer.from("picture");
    const rules = { rules: ["no hats"] };
    conversation.generate.mockResolvedValue(
      reply({
        image,
        imagePrompt: "a wolf",
        imageRules: rules,
        imageRuleParentIds: ["90"],
        castUserIds: ["8"],
      }),
    );
    const words = { id: "501", attachments: new Map() };
    const picture = {
      id: "502",
      attachments: Object.assign(
        new Map([
          [
            "1",
            {
              contentType: "image/png",
              name: "wolf.png",
              size: 1024 * 1024,
              url: "https://cdn.test/wolf.png",
            },
          ],
        ]),
        { some: () => true },
      ),
    };
    Object.assign(words.attachments, { some: () => false });
    post.mockResolvedValue({ sentMessages: [words, picture] });
    const posted = vi.spyOn(ChannelSessionCache, "recordBotPosts");
    const frozen = vi.spyOn(ChannelSessionCache, "appendFrozenTurns");
    const message = await answer();
    expect(message.fetch).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledExactlyOnceWith(
      "reply",
      message,
      "here",
      image,
      "a wolf",
      null,
      null,
      null,
      { ambient: false },
    );
    expect(posted).toHaveBeenCalledExactlyOnceWith(CHANNEL_ID, ["501", "502"]);
    const [channelId, turns] = frozen.mock.calls[0];
    expect([channelId, turns.length, turns[0].role]).toEqual([
      CHANNEL_ID,
      1,
      "system",
    ]);
    expect(turns[0].content).toContain("https://cdn.test/wolf.png");
    expect(keepRules).toHaveBeenCalledExactlyOnceWith(
      localMongo,
      picture,
      rules,
      image,
      ["90"],
    );
    expect(recordDrawingCast).toHaveBeenCalledExactlyOnceWith(
      localMongo,
      picture,
      ["8"],
      image,
    );
    expect(noticeLooks).toHaveBeenCalledOnce();
    expect(tracker.finishSuccess).toHaveBeenCalledOnce();
    expect(current.clearTraceId).toHaveBeenCalledOnce();
  });
});

describe("the line about a look", () => {
  const LINE = "-# look kept: Vesper, body: a wooden log";
  const small = expect.objectContaining({
    content: LINE,
    allowedMentions: expect.objectContaining({ repliedUser: false }),
  });

  beforeEach(() => lookReceiptFor.mockResolvedValue(LINE));

  it("goes under his words, and is not remembered as his", async () => {
    const recorded = vi.spyOn(ChannelSessionCache, "appendFrozenTurns");
    const message = await answer();
    expect(lookReceiptFor).toHaveBeenCalledExactlyOnceWith(message.id);
    expect(post.mock.calls[0][2]).toBe(`here\n${LINE}`);
    expect(message.reply).not.toHaveBeenCalled();
    expect(JSON.stringify(recorded.mock.calls)).not.toContain("look kept");
  });

  it("stands alone when a reaction was the whole answer", async () => {
    conversation.generate.mockResolvedValue(
      reply({ generatedText: null, reactionOnly: true }),
    );
    confirmReaction.mockResolvedValue("reacted");
    const message = await answer();
    expect(message.reply).toHaveBeenCalledExactlyOnceWith(small);
  });

  it("comes when he passed, and in parts when it is long", async () => {
    conversation.generate.mockResolvedValue(
      reply({ generatedText: null, passed: true }),
    );
    lookReceiptFor.mockResolvedValue(
      Array.from({ length: 10 }, () => `-# ${"a".repeat(390)}`).join("\n"),
    );
    const message = await answer();
    const parts = (
      message.reply.mock.calls as unknown as [{ content: string }][]
    ).map(([{ content }]) => content);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every(({ length }) => length <= 2000)).toBe(true);
    expect(parts.join("\n").match(/^-# a{390}$/gm)).toHaveLength(10);
  });

  it("still comes when the turn broke off with nothing to say", async () => {
    conversation.generate.mockResolvedValue(reply({ generatedText: null }));
    const message = await answer();
    expect(message.reply).toHaveBeenCalledTimes(2);
    expect(message.reply).toHaveBeenLastCalledWith(small);
  });
});

describe("a look", () => {
  it("may change while its turn is answered, and not after", async () => {
    const message = fakeMessage();
    conversation.generate.mockImplementation(async () => {
      expect(noteLookAttempt(message.id)).toBe(true);
      throw new Error("the model is down");
    });
    await answer(message);
    expect(conversation.generate).toHaveBeenCalledOnce();
    expect(noteLookAttempt(message.id)).toBe(false);
  });
});

describe("the history a turn is written from", () => {
  it("is the whole window without a session, and what came since with one", async () => {
    await answer();
    expect(conversation.extract.mock.calls[0][2]).toMatchObject({
      windowSize: 20,
    });
    vi.spyOn(ChannelSessionCache, "planFor").mockReturnValue({
      mode: "piggyback",
      skipIds: new Set(["11"]),
      session: {
        watermarkId: "10",
        messageIds: new Set(["9"]),
        frozenConversation: [{ role: "assistant", content: "before" }],
        participantUserIds: ["2"],
      },
    } as never);
    await answer();
    const options = conversation.extract.mock.calls[1][2];
    expect(options).toMatchObject({
      afterId: "10",
      skipMessageIds: new Set(["11"]),
      extraInContextIds: new Set(["9"]),
    });
    expect(options).not.toHaveProperty("windowSize");
    expect(conversation.generate.mock.calls[1][0]).toMatchObject({
      conversation: [
        { role: "assistant", content: "before" },
        { role: "user", content: "look" },
      ],
      session: {
        channelId: CHANNEL_ID,
        piggyback: true,
        cumulativeParticipantUserIds: ["2"],
      },
      replyMode: "mention",
    });
  });
});
