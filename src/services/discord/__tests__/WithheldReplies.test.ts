// 2026-10-15, #politics: Rodrigo replied "@Lupos draw this" to glitterbug's
// message and Lupos answered that glitterbug "posted literally nothing".
// Lupos runs without the MessageContent intent (withheld since Discord's
// review enforcement on 2026-10-09), so Discord sent glitterbug's message
// blank and the prompt showed it as a message that said nothing. These
// replay that turn through the real extraction and prompt build: blind, it
// must read as hidden (and Lupos must say how to show it to him); shown
// with "Show Lupos", it must read in full.

vi.mock("#root/services/AIService.ts", () => ({
  default: {
    captionImages: vi.fn(async () => ({ images: [], imagesMap: new Map() })),
    transcribeAudioUrls: vi.fn(async () => ({ transcriptionsMap: new Map() })),
    generateTextDetermineHowManyMessagesToFetch: vi.fn(async () => 5),
    _getTraceParams: () => ({ traceId: "trace-1" }),
  },
}));
vi.mock("#root/services/DiscordUtilityService.ts", () => ({
  default: {
    extractImageUrlsFromMessage: vi.fn(async () => []),
    extractAudioUrlsFromMessage: vi.fn(async () => []),
    getUsernameNoSpaces: () => "someone",
    retrieveMessageReferenceFromMessage: vi.fn(async () => null),
    retrieveMemberFromGuildById: vi.fn(async () => null),
    getDisplayName: vi.fn(async () => "Someone"),
  },
}));
vi.mock("#root/services/PrismService.ts", () => ({
  default: { generateAgentResponse: vi.fn() },
  conversationIdOf: () => null,
}));
vi.mock("#root/services/CensorService.ts", () => ({
  default: { removeFlaggedWords: (text: string) => text },
}));
vi.mock("#root/formatters/LogFormatter.ts", () => ({
  default: new Proxy(
    {},
    {
      get:
        (_target, name) =>
        (...args: unknown[]) =>
          name === "error" ? [(args[1] as Error)?.stack ?? args[1]] : [],
    },
  ),
}));

const { Collection, GatewayIntentBits, IntentsBitField } =
  await import("discord.js");
const PrismService = (await import("#root/services/PrismService.ts")).default;
const ChannelSessionCache = (await import("../ChannelSessionCache.ts")).default;
const { extractContentFromMessages } =
  await import("../ConversationExtractor.ts");
const { buildAndGenerateReply } = await import("../PromptBuilder.ts");
const { applyLends, clearLends, lendMessage } =
  await import("../LentMessages.ts");

const BOT_ID = "1198099566088699904";
const GLITTERBUG_ID = "296463274340384769";
const RODRIGO_ID = "166745313258897409";
const CHANNEL_ID = "762734438375096380";
const GLITTERBUG_TEXT =
  "I beat chatter in-game and posted clip, he got personal and also drug my buddies kid into it";

// Granted what Discord grants Lupos today: no MessageContent.
const client = {
  user: { id: BOT_ID, username: "Lupos", displayAvatarURL: () => null },
  options: {
    intents: new IntentsBitField([
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.GuildMembers,
    ]),
  },
};

const channel = {
  id: CHANNEL_ID,
  name: "politics",
  messages: {
    cache: new Collection(),
    fetch: vi.fn(async (_id: string): Promise<unknown> => null),
  },
};

function fakeMessage({
  id,
  content,
  authorId,
  username,
  referenceId,
}: {
  id: string;
  content: string;
  authorId: string;
  username: string;
  referenceId?: string;
}) {
  return {
    id,
    content,
    cleanContent: content,
    client,
    guild: {
      id: "609471635308937237",
      name: "Whitemane Forever",
      memberCount: 3,
      premiumSubscriptionCount: 0,
      channels: { cache: { size: 1 } },
      members: { cache: new Collection() },
    },
    guildId: "609471635308937237",
    channelId: CHANNEL_ID,
    channel,
    createdTimestamp: Date.parse("2026-10-15T19:00:00Z"),
    editedTimestamp: null,
    author: {
      id: authorId,
      username,
      globalName: null,
      createdTimestamp: Date.parse("2020-01-01T00:00:00Z"),
    },
    member: null,
    attachments: new Collection(),
    stickers: new Collection(),
    embeds: [],
    reactions: { cache: new Collection() },
    mentions: {
      users: new Collection(),
      members: new Collection(),
      repliedUser: null,
    },
    reference: referenceId ? { messageId: referenceId } : null,
  };
}
type FakeMessage = ReturnType<typeof fakeMessage>;

/** glitterbug's message as Discord sends it to Lupos: blank. */
const glitterbugAsSent = () =>
  fakeMessage({
    id: "1560366489477976085",
    content: "",
    authorId: GLITTERBUG_ID,
    username: "glitterbug",
  });
const drawThis = () =>
  fakeMessage({
    id: "1560366890654892123",
    content: `<@${BOT_ID}> draw this`,
    authorId: RODRIGO_ID,
    username: "rod.dev",
    referenceId: "1560366489477976085",
  });
/** What "Show Lupos" hands him: the message in full. */
const showGlitterbug = () =>
  lendMessage({ ...glitterbugAsSent(), content: GLITTERBUG_TEXT } as never);

function history(messages: FakeMessage[]) {
  return new Collection(
    messages.map((message) => [message.id, message]),
  ) as never;
}

/** One turn: extraction, then the prompt sent to Prism. */
async function turn(trigger: FakeMessage, recent: FakeMessage[]) {
  const queuedDatum = { message: trigger, recentMessages: history(recent) };
  // replyMessage does this as the turn starts.
  applyLends(queuedDatum.recentMessages);
  const extraction = await extractContentFromMessages(
    queuedDatum as never,
    {} as never,
    { windowSize: 5 },
  );
  await buildAndGenerateReply({
    ...extraction,
    queuedDatum,
    localMongo: {},
  } as never);
  const sent = vi.mocked(PrismService.generateAgentResponse).mock.calls[0][0];
  return {
    envelopes: extraction.conversation.map(
      (message: { content: unknown }) => message.content as string,
    ),
    directive: sent.messages.at(-1)!.content as string,
  };
}

beforeEach(() => {
  clearLends();
  ChannelSessionCache.clearAll();
  channel.messages.fetch.mockReset();
  channel.messages.fetch.mockResolvedValue(null);
  vi.mocked(PrismService.generateAgentResponse).mockReset();
  vi.mocked(PrismService.generateAgentResponse).mockResolvedValue({
    text: "ok",
    images: [],
    toolCalls: [],
    toolResults: [],
    audioRef: null,
  } as never);
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a reply to a message Discord withheld", () => {
  it("reads as hidden, and Lupos says how to show it to him", async () => {
    const glitterbug = glitterbugAsSent();
    const ask = drawThis();
    const { envelopes, directive } = await turn(ask, [glitterbug, ask]);
    expect(envelopes[0]).toContain(
      `<discord-message id="1560366489477976085" author="glitterbug" author-id="${GLITTERBUG_ID}" time="2026-10-15T12:00:00-07:00" content-withheld="true">`,
    );
    expect(envelopes[1]).toContain(
      `<replying-to id="1560366489477976085" author="glitterbug" author-id="${GLITTERBUG_ID}" in-context="true" content-withheld="true" />`,
    );
    expect(envelopes[1]).toContain("draw this");
    expect(directive).toContain(`<respond-to id="1560366890654892123"`);
    expect(directive).toContain(
      "Never call it empty and never guess what it says.",
    );
    expect(directive).toContain(
      "This one replies to glitterbug's message, which you can't see.",
    );
    expect(directive).toContain("Apps → Show Lupos");
  });

  it("reads in full once someone showed it to him, and Discord's copy stays blank", async () => {
    const glitterbug = glitterbugAsSent();
    const ask = drawThis();
    showGlitterbug();
    const { envelopes, directive } = await turn(ask, [glitterbug, ask]);
    expect(envelopes[0]).toContain(`<content>\n${GLITTERBUG_TEXT}\n</content>`);
    expect(envelopes[0]).not.toContain("content-withheld");
    expect(envelopes[1]).toContain('in-context="true" />');
    expect(directive).toBe(
      `<respond-to id="1560366890654892123" author="rod.dev" author-id="${RODRIGO_ID}" />`,
    );
    expect(glitterbug.content).toBe("");
  });

  it("quotes a shown message that is older than the history in full", async () => {
    const ask = drawThis();
    channel.messages.fetch.mockResolvedValue(glitterbugAsSent());
    showGlitterbug();
    const { envelopes, directive } = await turn(ask, [ask]);
    expect(channel.messages.fetch).toHaveBeenCalledWith("1560366489477976085");
    expect(envelopes[0]).toContain(
      `<replying-to id="1560366489477976085" author="glitterbug" author-id="${GLITTERBUG_ID}" time="2026-10-15T12:00:00-07:00">`,
    );
    expect(envelopes[0]).toContain(GLITTERBUG_TEXT);
    expect(directive).not.toContain("Show Lupos");
  });
});
