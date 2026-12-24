// What the extraction hands the prompt about people and their emojis.

vi.mock("#root/services/AIService.ts", () => ({
  default: {
    captionImages: vi.fn(async (urls: string[]) => ({
      images: urls.map(() => "a picture"),
      imagesMap: new Map(
        urls.map((url) => [`hash of ${url}`, { url, caption: "a picture" }]),
      ),
    })),
    transcribeAudioUrls: vi.fn(),
  },
}));
vi.mock("#root/services/DiscordUtilityService.ts", () => ({
  default: {
    getUsernameNoSpaces: () => "alice",
    extractAudioUrlsFromMessage: vi.fn(async () => []),
    extractImageUrlsFromMessage: vi.fn(async () => []),
  },
}));

const { Collection } = await import("discord.js");
const { extractContentFromMessages, extractEmojisFromAllMessage } =
  await import("../ConversationExtractor.ts");

const ALICE = "800000000000000001";
const GUILD = "600000000000000001";

function messageFrom(member: { avatar: string | null }, avatar: string | null) {
  const message = {
    id: "700000000000000042",
    content: "hi",
    createdTimestamp: 1_700_000_000_000,
    author: { id: ALICE, username: "alice", avatar },
    member: { id: ALICE, guild: { id: GUILD }, ...member },
    guild: { id: GUILD },
    client: { user: { id: "900000000000000001" } },
    mentions: { users: new Collection(), members: new Collection() },
    attachments: new Collection(),
    stickers: new Collection(),
    reactions: { cache: new Collection() },
    embeds: [],
    reference: null,
  };
  return message;
}

async function avatarOf(message: ReturnType<typeof messageFrom>) {
  const { participantsAvatarsCollection } = await extractContentFromMessages(
    {
      message,
      recentMessages: new Collection([[message.id, message]]),
    } as never,
    {} as never,
    { windowSize: 5 },
  );
  return participantsAvatarsCollection.get(ALICE);
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("participants' avatar links", () => {
  it("a server avatar is linked where Discord keeps it", async () => {
    expect(await avatarOf(messageFrom({ avatar: "serverhash" }, "own"))).toBe(
      `https://cdn.discordapp.com/guilds/${GUILD}/users/${ALICE}/avatars/serverhash.png?size=512`,
    );
  });

  it("falls back to the account's own avatar, or to none", async () => {
    expect(await avatarOf(messageFrom({ avatar: null }, "own"))).toBe(
      `https://cdn.discordapp.com/avatars/${ALICE}/own.png?size=512`,
    );
    expect(await avatarOf(messageFrom({ avatar: null }, null))).toBeUndefined();
  });
});

describe("extractEmojisFromAllMessage", () => {
  const url = (id: string) => `https://cdn.discordapp.com/emojis/${id}.png`;

  it("finds every emoji, touching or not, at its own address", async () => {
    const emojis = await extractEmojisFromAllMessage(
      {
        content:
          "lol<:kek:111><a:party:222>!\n<:sad:333>, <@444> 12:30 <:kek:111>",
      } as never,
      {} as never,
    );
    expect(
      [...emojis].map(([emoji, found]) => [
        emoji,
        (found as { url: string }).url,
      ]),
    ).toEqual([
      ["<:kek:111>", url("111")],
      ["<a:party:222>", url("222")],
      ["<:sad:333>", url("333")],
    ]);
  });
});
