// What a guild message sets going before the question whether Lupos answers
// it: laughs that are deleted, the log line, the jukebox, a channel's role,
// and the maintenance countdown.

const settings = vi.hoisted(() => ({}) as Record<string, unknown>);
const lists = vi.hoisted(() => ({}) as Record<string, string[]>);
const steps = vi.hoisted(() => [] as string[]);
const deleteIfLaugh = vi.hoisted(() => vi.fn());
const addRoleToMember = vi.hoisted(() => vi.fn());
const relay = vi.hoisted(() => vi.fn());
const addressing = vi.hoisted(() => ({ mode: null as string | null }));

vi.mock("#root/config.ts", () => ({ default: settings }));
vi.mock("#root/arrays/channels.ts", () => ({
  default: [
    { id: "60", roleId: "role of 60" },
    { id: "61", roleId: "role of 61" },
  ],
}));
vi.mock("#root/wrappers/DiscordWrapper.ts", () => ({
  default: { getClient: vi.fn(), clients: [] },
  isMessageContentWithheld: () => false,
}));
vi.mock("#root/services/BotSettingsService.ts", () => ({
  default: { get: (name: string) => lists[name] ?? [] },
}));
vi.mock("#root/services/CensorService.ts", () => ({
  default: { containsFlaggedWords: () => false },
}));
vi.mock("#root/services/MongoService.ts", () => ({
  default: { getClient: () => null },
}));
vi.mock("#root/services/DiscordUtilityService.ts", () => ({
  default: { addRoleToMember },
}));
vi.mock("#root/services/YouTubeService.ts", () => ({
  default: Object.fromEntries(
    ["searchAndPlay", "stop", "next", "pause", "resume", "setVolume"].map(
      (method) => [
        method,
        async () => {
          await Promise.resolve();
          steps.push(method);
        },
      ],
    ),
  ),
}));
vi.mock("#root/services/discord/Addressee.ts", () => ({
  mentionsBot: () => false,
  resolveAddressing: async () => addressing.mode,
}));
vi.mock("#root/services/discord/LaughOnlyMessages.ts", () => ({
  deleteIfLaugh,
}));
vi.mock("#root/services/discord/DmInboxService.ts", () => ({
  default: { relayDirectMessage: relay },
}));
vi.mock("#root/services/discord/ReactionHighlights.ts", () => ({
  default: {},
}));
vi.mock("#root/services/discord/DeletedThreadWatch.ts", () => ({
  default: {},
}));

const { processMessage } = await import("../discord/IncomingMessages.ts");

const client = { user: { id: "1" } };

function fakeMessage(overrides: Record<string, unknown> = {}) {
  return {
    id: "100",
    content: "hello",
    cleanContent: "hello",
    guildId: "7",
    channelId: "60",
    createdAt: new Date(2026, 0, 2),
    createdTimestamp: Date.now(),
    author: { id: "2", username: "ana", bot: false },
    member: {
      roles: { cache: { some: () => false } },
      user: { id: "2", username: "ana" },
    },
    guild: { id: "7", name: "Whitemane" },
    channel: { id: "60", type: 0, name: "general" },
    reference: null,
    attachments: new Map(),
    stickers: new Map(),
    reply: vi.fn(),
    react: vi.fn(),
    ...overrides,
  };
}

const process = async (
  message: ReturnType<typeof fakeMessage>,
  actionType = "CREATE",
) => {
  await processMessage(
    client as never,
    {} as never,
    message as never,
    actionType,
  );
  return message;
};

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  for (const key of Object.keys(settings)) delete settings[key];
  for (const key of Object.keys(lists)) delete lists[key];
  Object.assign(settings, {
    CHANNEL_IDS_JUKEBOX: [],
    GUILD_ID_GROBBULUS: "404",
    GUILD_ID_PRIMARY: "7",
  });
  steps.length = 0;
  addressing.mode = null;
  deleteIfLaugh.mockReset().mockResolvedValue(true);
  addRoleToMember.mockReset();
  relay.mockReset();
});

afterEach(() => vi.restoreAllMocks());

describe("a listed member's laugh", () => {
  beforeEach(() => {
    lists.USER_IDS_LAUGH_ONLY_DELETED = ["2"];
    settings.CHANNEL_IDS_JUKEBOX = ["60"];
  });

  it("goes no further once it is deleted", async () => {
    await process(fakeMessage());
    expect(deleteIfLaugh).toHaveBeenCalledOnce();
    expect(steps).toEqual([]);
  });

  it("is only looked for in their new guild messages", async () => {
    await process(fakeMessage(), "UPDATE");
    await process(fakeMessage({ author: { id: "3", username: "bo" } }));
    await process(fakeMessage({ channel: { id: "60", type: 1 } }));
    expect(deleteIfLaugh).not.toHaveBeenCalled();
  });
});

describe("a direct message", () => {
  const direct = { channel: { id: "60", type: 1 } };

  it("is relayed when a person sent it now", async () => {
    const message = await process(fakeMessage(direct));
    expect(relay).toHaveBeenCalledExactlyOnceWith(client, message);
  });

  it("is dropped otherwise", async () => {
    await process(fakeMessage(direct), "UPDATE");
    await process(fakeMessage({ ...direct, author: { id: "3", bot: true } }));
    await process(fakeMessage({ ...direct, author: { id: "1", bot: false } }));
    expect(relay).not.toHaveBeenCalled();
  });
});

it("another server's messages and a disallowed member's go nowhere", async () => {
  lists.USER_IDS_DISALLOWED = ["3"];
  await process(fakeMessage({ guildId: "404" }));
  await process(fakeMessage({ author: { id: "3", username: "bo" } }));
  expect(console.log).not.toHaveBeenCalled();
});

it("logs a member's message with what it carries", async () => {
  await process(
    fakeMessage({
      attachments: new Map([
        ["1", { url: "https://cdn.test/a.png" }],
        ["2", { url: "https://cdn.test/b.png" }],
      ]),
      stickers: new Map([["1", { name: "wolf" }]]),
      reference: { messageId: "99" },
    }),
  );
  const [line] = vi.mocked(console.log).mock.calls[0];
  expect(String(line).split("\n").slice(1)).toEqual([
    "Message: hello",
    "Attachment Message: https://cdn.test/a.png, https://cdn.test/b.png",
    "Sticker Message: wolf",
    "Reply Message: Yes, to message ID 99",
    "Guild: Whitemane",
    "Channel: #general",
    expect.stringMatching(/^Author: .*ana/),
    "URL: https://discord.com/channels/7/60/100",
  ]);
});

it("the jukebox channel tries each command in turn", async () => {
  settings.CHANNEL_IDS_JUKEBOX = ["60"];
  await process(fakeMessage());
  expect(steps).toEqual([
    "searchAndPlay",
    "stop",
    "next",
    "pause",
    "resume",
    "setVolume",
  ]);
});

describe("a member who talks to Lupos", () => {
  beforeEach(() => {
    addressing.mode = "mention";
    settings.UNDER_MAINTENANCE = true;
  });

  it("gets the role of the channel, and the countdown under maintenance", async () => {
    vi.useFakeTimers();
    const sent = { edit: vi.fn(), delete: vi.fn() };
    const message = fakeMessage({ reply: vi.fn(async () => sent) });
    await process(message);
    expect(addRoleToMember).toHaveBeenCalledExactlyOnceWith(
      message.member,
      "role of 60",
    );
    expect(message.reply).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        content:
          "I AM CURRENTLY UNDER MAINTENANCE, TRY AGAIN LATER.\nMESSAGE SELF DESTRUCTING IN 10 SECONDS",
      }),
    );
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sent.edit).toHaveBeenCalledTimes(9);
    expect(sent.delete).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  it("hears nothing about maintenance on another server", async () => {
    const message = await process(fakeMessage({ guild: { id: "8" } }));
    expect(message.reply).not.toHaveBeenCalled();
  });
});
