// Which messages of a channel become the conversation, and what each one
// becomes: a member's an envelope with everything around it, the bot's own
// words an assistant turn with what the platform added beside it.

import { Collection } from "discord.js";

vi.mock("#root/services/AIService.ts", () => ({
  default: {
    captionImages: vi.fn(),
    transcribeAudioUrls: vi.fn(),
    generateTextDetermineHowManyMessagesToFetch: vi.fn(async () => 2),
  },
}));
vi.mock("#root/services/DiscordUtilityService.ts", () => ({
  default: {
    extractImageUrlsFromMessage: vi.fn(async () => []),
    extractAudioUrlsFromMessage: vi.fn(async () => []),
    getUsernameNoSpaces: ({ author }: { author: { username: string } }) =>
      author.username,
  },
}));
vi.mock("#root/formatters/LogFormatter.ts", () => ({
  default: {
    captionSuccess: ({ caption }: { caption: string }) => ["caption", caption],
    transcribeSuccess: ({ transcription }: { transcription: string }) => [
      "heard",
      transcription,
    ],
  },
}));

const AIService = (await import("#root/services/AIService.ts")).default;
const DiscordUtilityService = (
  await import("#root/services/DiscordUtilityService.ts")
).default;
const { extractContentFromMessages } =
  await import("../ConversationExtractor.ts");

const BOT = "900000000000000001";
const client = { user: { id: BOT } };
const channel = {
  messages: {
    cache: new Collection<string, unknown>(),
    fetch: vi.fn(async (_id: string): Promise<unknown> => null),
  },
};

const user = (id: string, username = `user-${id}`) => ({
  id,
  username,
  globalName: null,
  displayAvatarURL: () => null,
});

/** A message by member `authorId`; `more` replaces any of its fields. */
const said = (id: number, authorId: string, more: object = {}) => ({
  id: String(id),
  content: `message ${id}`,
  author: user(authorId),
  member: null,
  client,
  guild: { id: "guild" },
  channel,
  createdTimestamp: Date.parse("2026-06-01T12:00:00Z") + id * 1000,
  editedTimestamp: null,
  attachments: new Collection<string, unknown>(),
  stickers: new Collection<string, unknown>(),
  embeds: [],
  reactions: { cache: new Collection() },
  mentions: { users: new Collection(), members: new Collection() },
  reference: null,
  ...more,
});

type FakeMessage = ReturnType<typeof said>;

const attached = (...files: object[]) => ({
  attachments: new Collection(files.map((file, i) => [String(i), file])),
});

/** Extract from `messages`, the last of which is the one he answers. */
const extract = (messages: FakeMessage[], options: object = {}) =>
  extractContentFromMessages(
    {
      message: messages.at(-1) as never,
      recentMessages: new Collection(
        messages.map((message) => [message.id, message]),
      ) as never,
    },
    {} as never,
    options,
  );

beforeEach(() => {
  vi.mocked(AIService.captionImages)
    .mockReset()
    .mockResolvedValue({ images: [], imagesMap: new Map() } as never);
  vi.mocked(AIService.transcribeAudioUrls)
    .mockReset()
    .mockResolvedValue({ transcriptionsMap: new Map() } as never);
  channel.messages.cache.clear();
  channel.messages.fetch.mockReset().mockResolvedValue(null);
  for (const method of ["log", "warn"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
});

describe("the messages of the conversation", () => {
  const five = () => [1, 2, 3, 4, 5].map((id) => said(id, "10"));

  it("are the newest, as many as asked for or as the wording calls for", async () => {
    const asked = await extract(five(), { windowSize: 3 });
    expect(asked.representedMessageIds).toEqual(["3", "4", "5"]);
    const guessed = await extract(five());
    expect(guessed.representedMessageIds).toEqual(["4", "5"]);
  });

  it("are those after the watermark that the session does not hold", async () => {
    const onWindowSelected = vi.fn();
    const messages = [...five(), said(6, "10", { id: "not-a-snowflake" })];
    const running = extract(messages, {
      afterId: "2",
      skipMessageIds: new Set(["4"]),
      windowSize: 1,
      onWindowSelected,
    });
    // Before anything is waited for: the caller starts its own work on it.
    expect(onWindowSelected).toHaveBeenCalledTimes(1);
    const { representedMessageIds } = await running;
    expect(representedMessageIds).toEqual(["3", "5"]);
  });

  it("are none outside a server", async () => {
    const result = await extract([said(1, "10", { guild: null })]);
    expect(result.conversation).toEqual([]);
    expect(result.representedMessageIds).toEqual([]);
  });

  it("leave out one whose author has no id", async () => {
    const { representedMessageIds } = await extract([
      said(1, ""),
      said(2, "10"),
    ]);
    expect(representedMessageIds).toEqual(["2"]);
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("missing ID in message: 1"),
    );
  });
});

describe("a member's message", () => {
  it("says where it stands among those they sent in a row", async () => {
    const { conversation } = await extract(
      [
        said(1, "10"),
        said(2, "10"),
        said(3, "20"),
        said(4, BOT),
        said(5, "20"),
        said(6, "20"),
        said(7, "20"),
      ],
      { windowSize: 7 },
    );
    const places = conversation.map(
      ({ content }) => String(content).match(/sequence="([^"]*)"/)?.[1],
    );
    expect(places).toEqual([
      "1/2",
      "2/2",
      undefined,
      undefined,
      "1/3",
      "2/3",
      "3/3",
    ]);
  });

  it("carries what was heard in it and the pictures that can be shown", async () => {
    vi.mocked(
      DiscordUtilityService.extractAudioUrlsFromMessage,
    ).mockResolvedValueOnce(["https://cdn/voice.ogg"]);
    vi.mocked(AIService.transcribeAudioUrls).mockResolvedValueOnce({
      transcriptionsMap: new Map([
        ["hash", { url: "https://cdn/voice.ogg", transcription: "hello wolf" }],
      ]),
    } as never);
    vi.mocked(
      DiscordUtilityService.extractImageUrlsFromMessage,
    ).mockResolvedValueOnce(["https://cdn/a.png", "https://cdn/gone.png"]);
    vi.mocked(AIService.captionImages).mockResolvedValueOnce({
      images: [],
      imagesMap: new Map([
        ["h", { hash: "h", url: "https://cdn/a.png", caption: "a wolf" }],
      ]),
      failed: new Map([["https://cdn/gone.png", "unreadable"]]),
    } as never);
    const result = await extract([said(1, "10")]);
    const [turn] = result.conversation;
    expect(turn).toMatchObject({
      role: "user",
      name: "user-10",
      images: ["https://cdn/a.png"],
    });
    expect(turn.content).toContain("hello wolf");
    expect(turn.content).toContain("a wolf");
    expect([...result.messagesTranscriptionsCollection.keys()]).toEqual(["1"]);
    expect([...result.messagesImagesCollection.get("1")!.keys()]).toEqual([
      "https://cdn/a.png",
      "https://cdn/gone.png",
    ]);
    expect(console.log).toHaveBeenCalledWith("heard", "hello wolf");
    expect(console.log).toHaveBeenCalledWith("caption", "a wolf");
  });

  it("goes on without the lookups that failed", async () => {
    vi.mocked(
      DiscordUtilityService.extractAudioUrlsFromMessage,
    ).mockResolvedValueOnce(["https://cdn/voice.ogg"]);
    vi.mocked(AIService.transcribeAudioUrls).mockRejectedValueOnce(
      new Error("no ears"),
    );
    vi.mocked(
      DiscordUtilityService.extractImageUrlsFromMessage,
    ).mockResolvedValueOnce(["https://cdn/a.png"]);
    vi.mocked(AIService.captionImages).mockRejectedValue(new Error("no eyes"));
    const result = await extract([said(1, "10", { content: "<:hm:123>" })]);
    expect(result.conversation).toHaveLength(1);
    expect(result.messagesTranscriptionsCollection.size).toBe(0);
    expect(result.messagesImagesCollection.size).toBe(0);
    expect(result.messagesEmojisCollection.size).toBe(0);
  });

  it("names a reply's parent deleted when nothing holds it", async () => {
    const reply = (id: number, to: string) =>
      said(id, "10", { reference: { messageId: to } });
    channel.messages.fetch.mockRejectedValueOnce(new Error("Unknown Message"));
    channel.messages.cache.set("90", said(90, "20", { content: "cached" }));
    const { conversation } = await extract([reply(1, "80"), reply(2, "90")]);
    expect(conversation[0].content).toContain(
      '<replying-to id="80" deleted="true"',
    );
    expect(conversation[1].content).toContain("cached");
    expect(channel.messages.fetch).toHaveBeenCalledTimes(1);
    expect(console.log).toHaveBeenCalledWith(
      "Could not fetch replied message 80:",
      "Unknown Message",
    );
  });

  it("refers by id to a parent the session holds already", async () => {
    channel.messages.cache.set("90", said(90, "20", { content: "cached" }));
    const { conversation } = await extract(
      [said(1, "10", { reference: { messageId: "90" } })],
      { extraInContextIds: new Set(["90"]) },
    );
    expect(conversation[0].content).toContain('in-context="true"');
    expect(conversation[0].content).not.toContain("cached");
  });
});

describe("the bot's own message", () => {
  it("is what it said, then what it posted with it", async () => {
    const own = said(1, BOT, {
      ...attached(
        {
          name: "a_wolf-moon.png",
          contentType: "image/png",
          url: "https://cdn/wolf.png",
          width: 640,
          height: 480,
          size: 1024 * 1024,
        },
        {
          name: "clip.mp4",
          contentType: "video/mp4",
          url: "https://cdn/clip.mp4",
          proxyURL: "https://media/clip.mp4",
          size: 2 * 1024 * 1024,
        },
        { name: "song.mp3", contentType: "audio/mpeg", url: "attachment://x" },
        { name: "notes.txt", contentType: null, url: "https://cdn/notes.txt" },
      ),
      embeds: [{ title: "A card", fields: [{ name: "Wins", value: "3" }] }],
    });
    const { conversation } = await extract([own, said(2, "10")]);
    expect(conversation.map(({ role }) => role)).toEqual([
      "assistant",
      "system",
      "user",
    ]);
    expect(conversation[0]).toMatchObject({ content: "message 1" });
    const annotation = String(conversation[1].content);
    expect(annotation).toContain('<message-annotation for="1">');
    // Nobody described it: its own name stands in for the caption.
    expect(annotation).toContain("a wolf moon.png");
    expect(annotation).toContain("640x480");
    expect(annotation).toContain("https://cdn/wolf.png");
    expect(annotation).toContain("https://media/clip.mp4");
    expect(annotation).toContain("song.mp3");
    expect(annotation).not.toContain("attachment://x");
    expect(annotation).toContain("https://cdn/notes.txt");
    expect(annotation).toContain("A card");
    expect(annotation).toContain("Wins: 3");
  });

  it("is no turn at all when it holds nothing", async () => {
    const { conversation, representedMessageIds } = await extract([
      said(1, BOT, { content: "  " }),
      said(2, "10"),
    ]);
    expect(conversation.map(({ role }) => role)).toEqual(["user"]);
    expect(representedMessageIds).toEqual(["1", "2"]);
  });
});

describe("the people of the conversation", () => {
  it("are its authors and those it mentions, each once", async () => {
    const member = (id: string) => ({
      id,
      displayName: `member-${id}`,
      displayAvatarURL: () => null,
    });
    const mentions = (userIds: string[], memberIds: string[]) => ({
      mentions: {
        users: new Collection(userIds.map((id) => [id, user(id)])),
        members: new Collection(memberIds.map((id) => [id, member(id)])),
      },
    });
    const result = await extract(
      [
        said(1, "10", mentions(["30", "40"], ["30"])),
        said(2, "20", { member: member("20"), ...mentions([BOT], [BOT]) }),
        said(3, "20", mentions(["50"], [])),
        said(4, BOT, mentions(["60"], [])),
      ],
      { windowSize: 4 },
    );
    const idsOf = (people: { keys(): Iterable<string> }) => [...people.keys()];
    expect(idsOf(result.participantsCollection)).toEqual(["10", "20"]);
    expect(idsOf(result.participantsUsersCollection)).toEqual(["10", "20"]);
    expect(idsOf(result.participantsMembersCollection)).toEqual(["20"]);
    expect(idsOf(result.memberMentionsCollection)).toEqual(["30"]);
    expect(idsOf(result.userMentionsCollection)).toEqual(["40", "50"]);
  });
});
