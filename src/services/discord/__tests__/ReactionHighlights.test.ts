// ============================================================
// ReactionHighlights.test.ts — from a reaction to #highlights
// ============================================================
// Reactions are discord.js-shaped fakes whose users are asked for page by
// page, as after a restart. The post is read as the embeds sent.
// ============================================================

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ChannelType,
  Collection,
  DiscordAPIError,
  MessageReferenceType,
  ReactionType,
  StickerFormatType,
} from "discord.js";
import type {
  APIEmbed,
  Client,
  EmbedBuilder,
  Message,
  MessageReaction,
  User,
} from "discord.js";
import type { MongoClient } from "mongodb";
import {
  GUILD_ID,
  ReadMessageHistory,
  ViewChannel,
  makeChannel,
} from "#root/services/__tests__/support/fakeDiscord.ts";

const HIGHLIGHTS_ID = "210000000000000009";
const PUBLIC_ID = "210000000000000001";
const STAFF_ID = "210000000000000002";

const posts = new Map<string, string>();
const highlights = {
  send: vi.fn(),
  edit: vi.fn(),
  fetch: vi.fn(),
};
const grantHighlightBonus = vi.fn();

vi.mock("#root/config.ts", () => ({
  default: {
    GUILD_ID_PRIMARY: "100000000000000001",
    CHANNEL_ID_HIGHLIGHTS: "210000000000000009",
    CHANNEL_ID_BOOTY_BAE: "210000000000000008",
  },
}));
vi.mock("#root/services/MongoService.ts", () => ({
  default: {
    getClient: () => ({}),
    getDb: () => ({
      collection: () => ({
        findOne: async ({ messageId }: { messageId: string }) =>
          posts.has(messageId)
            ? { highlightMessageId: posts.get(messageId) }
            : null,
        updateOne: async (
          { messageId }: { messageId: string },
          { $set }: { $set: { highlightMessageId: string } },
        ) => posts.set(messageId, $set.highlightMessageId),
      }),
    }),
  },
}));
vi.mock("#root/services/DiscordUtilityService.ts", () => ({
  default: {
    syncReactionsToMongo: vi.fn(),
    getChannelById: () => ({
      send: highlights.send,
      messages: { fetch: highlights.fetch },
    }),
    getDisplayNameFromUserOrMember: () => "Ana",
  },
}));
vi.mock("#root/services/ScraperService.ts", () => ({
  default: { scrapeTenor: async () => ({ image: "https://tenor.test/a.gif" }) },
}));
vi.mock("#root/jobs/event-driven/ReactJob.ts", () => ({
  default: { processJob: vi.fn() },
}));
vi.mock("#root/commands/utility/gold/activityGold.ts", () => ({
  default: { handleReactionReceived: vi.fn(), grantHighlightBonus },
}));

const { default: ReactionHighlights } =
  await import("../ReactionHighlights.ts");
const { default: DiscordState } = await import("../DiscordState.ts");

function unknownMessage(): DiscordAPIError {
  return new DiscordAPIError(
    { code: 10008, message: "Unknown Message" },
    10008,
    404,
    "GET",
    "",
    {},
  );
}

const guild = {
  id: GUILD_ID,
  name: "Test Guild",
  roles: { everyone: { id: GUILD_ID } },
};

function channel(id: string, isPublic: boolean, fetchable: object[] = []) {
  const flags = isPublic ? [ViewChannel, ReadMessageHistory] : [];
  const base = makeChannel({
    id,
    name: isPublic ? "general" : "staff",
    type: ChannelType.GuildText,
    grants: { [GUILD_ID]: flags },
  });
  return Object.assign(base, {
    guild,
    isDMBased: () => false,
    messages: {
      fetch: vi.fn(async (messageId: string) => {
        const found = fetchable.find(
          (message) => (message as { id: string }).id === messageId,
        );
        if (!found) throw unknownMessage();
        return found;
      }),
    },
  });
}

interface FakeReaction {
  emoji?: { name: string; id: string | null; animated?: boolean };
  /** Who reacted, by number. */
  by: number[];
  burstBy?: number[];
}

function react({ emoji, by, burstBy = [] }: FakeReaction) {
  const fetch = vi.fn(
    async ({
      type,
      limit,
      after,
    }: {
      type: ReactionType;
      limit: number;
      after?: string;
    }) => {
      const ids = (type === ReactionType.Super ? burstBy : by)
        .map((number) => String(1000 + number))
        .filter((id) => !after || id > after)
        .slice(0, limit);
      return new Collection(ids.map((id) => [id, { id }]));
    },
  );
  return {
    emoji: emoji ?? { name: "🔥", id: null },
    count: by.length + burstBy.length,
    countDetails: { normal: by.length, burst: burstBy.length },
    users: { cache: new Collection(), fetch },
  };
}

function media(...files: [name: string, contentType?: string][]) {
  return new Collection(
    files.map(([name, contentType], index) => [
      String(index),
      { name, contentType, url: `https://cdn.test/${name}` },
    ]),
  );
}

const emptyMedia = () => ({
  attachments: media(),
  stickers: new Collection<string, object>(),
});

function makeReacted(reactions: FakeReaction[], overrides: object = {}) {
  return {
    id: "400000000000000001",
    url: "https://discord.com/channels/1/2/3",
    content: "look at this",
    guild,
    channel: channel(PUBLIC_ID, true),
    channelId: PUBLIC_ID,
    author: { id: "7", avatar: null },
    member: null,
    createdTimestamp: 1_700_000_000_000,
    reference: null,
    ...emptyMedia(),
    reactions: {
      cache: new Collection(reactions.map((r, i) => [String(i), react(r)])),
    },
    ...overrides,
  } as unknown as Message;
}

const people = (count: number, from = 1) =>
  Array.from({ length: count }, (_, index) => index + from);

async function handle(
  event: "Create" | "Remove",
  message: Message,
  channels: ReturnType<typeof channel>[] = [],
) {
  const client = {
    channels: { cache: new Map(channels.map((c) => [c.id, c])) },
  } as unknown as Client;
  await ReactionHighlights[`handleReaction${event}`](
    client,
    {} as MongoClient,
    { message } as unknown as MessageReaction,
    { id: "1001", username: "ben" } as User,
  );
}

function sent(call = highlights.send.mock.calls[0]): APIEmbed[] {
  const [{ embeds }] = call as [{ embeds: EmbedBuilder[] }];
  return embeds.map((embed) => embed.toJSON());
}

function field(embed: APIEmbed, name: string): string | undefined {
  return embed.fields?.find((candidate) => candidate.name === name)?.value;
}

beforeEach(() => {
  posts.clear();
  DiscordState.reactionMessages.clear();
  grantHighlightBonus.mockReset();
  highlights.send.mockReset().mockResolvedValue({ id: "900" });
  highlights.edit.mockReset();
  highlights.fetch.mockReset().mockResolvedValue({ edit: highlights.edit });
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});

describe("who counts", () => {
  it("counts each person once, whatever they reacted with", async () => {
    const heart = { name: "❤️", id: null };
    await handle(
      "Create",
      makeReacted([{ by: people(4) }, { emoji: heart, by: people(4) }]),
    );
    expect(highlights.send).not.toHaveBeenCalled();

    await handle(
      "Create",
      makeReacted([{ by: people(4) }, { emoji: heart, by: [4, 5] }]),
    );
    expect(field(sent()[0], "Reactions")).toBe("🔥 4  ❤️ 2\n5 people reacted");
  });

  it("asks for every page and for super reactions", async () => {
    await handle(
      "Create",
      makeReacted([{ by: people(150), burstBy: people(3, 200) }]),
    );
    expect(field(sent()[0], "Reactions")).toBe("🔥 153\n153 people reacted");
  });

  it("shows a custom emoji as itself, with its picture", async () => {
    const emoji = { name: "pog", id: "555", animated: true };
    await handle("Create", makeReacted([{ emoji, by: people(5) }]));
    const [card] = sent();
    expect(field(card, "Reactions")).toMatch(/^<a:pog:555> 5\n/);
    expect(card.thumbnail?.url).toBe(
      "https://cdn.discordapp.com/emojis/555.gif",
    );
    expect(card.footer?.text).toBe("Test Guild");
  });
});

describe("what may be shown", () => {
  it("nothing from a channel not everyone can read", async () => {
    const staff = channel(STAFF_ID, false);
    await handle(
      "Create",
      makeReacted([{ by: people(9) }], { channel: staff, channelId: STAFF_ID }),
    );
    expect(highlights.send).not.toHaveBeenCalled();
  });

  it("not a highlight of a highlight", async () => {
    const overrides = {
      channel: channel(HIGHLIGHTS_ID, true),
      channelId: HIGHLIGHTS_ID,
    };
    await handle("Create", makeReacted([{ by: people(9) }], overrides));
    expect(highlights.send).not.toHaveBeenCalled();
  });

  it("a reaction in a DM is ignored", async () => {
    await handle("Create", makeReacted([{ by: people(9) }], { guild: null }));
    await handle("Remove", makeReacted([{ by: people(9) }], { guild: null }));
    expect(highlights.send).not.toHaveBeenCalled();
  });

  const replyTo = (channelId: string) => ({
    reference: {
      type: MessageReferenceType.Default,
      messageId: "77",
      channelId,
    },
  });
  const parent = (content: string) => ({
    id: "77",
    url: "https://discord.com/channels/1/2/77",
    content,
    ...emptyMedia(),
  });

  it("quotes the message it answers, cut to what an embed holds", async () => {
    const source = channel(PUBLIC_ID, true, [parent("x".repeat(3000))]);
    await handle(
      "Create",
      makeReacted([{ by: people(5) }], replyTo(PUBLIC_ID)),
      [source],
    );
    const quote = field(sent()[0], "Replying To");
    expect(quote).toHaveLength(1024);
    expect(quote?.endsWith("…")).toBe(true);
  });

  it("leaves the quote out when it is deleted or private", async () => {
    await handle(
      "Create",
      makeReacted([{ by: people(5) }], replyTo(PUBLIC_ID)),
      [channel(PUBLIC_ID, true)],
    );
    const staff = channel(STAFF_ID, false, [parent("secret plan")]);
    await handle(
      "Create",
      makeReacted([{ by: people(5) }], { id: "2", ...replyTo(STAFF_ID) }),
      [staff],
    );
    expect(highlights.send).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(highlights.send.mock.calls)).not.toContain("secret");
    expect(staff.messages.fetch).not.toHaveBeenCalled();
    expect(field(sent()[0], "Replying To")).toBeUndefined();
  });

  it("shows a forwarded message's text", async () => {
    const snapshot = { content: "forwarded words", ...emptyMedia() };
    await handle(
      "Create",
      makeReacted([{ by: people(5) }], {
        content: "",
        reference: {
          type: MessageReferenceType.Forward,
          messageId: "77",
          channelId: STAFF_ID,
        },
        messageSnapshots: new Collection([["77", snapshot]]),
      }),
    );
    expect(field(sent()[0], "Forwarded")).toBe("forwarded words");
  });
});

describe("pictures and other media", () => {
  async function post(overrides: object) {
    await handle("Create", makeReacted([{ by: people(5) }], overrides));
    return sent();
  }

  it("shows up to four pictures as one gallery, and links to the rest", async () => {
    const names = people(5).map((n): [string, string] => [
      `${n}.png`,
      "image/png",
    ]);
    const embeds = await post({ attachments: media(...names) });
    expect(embeds.map(({ image }) => image?.url)).toEqual(
      people(4).map((n) => `https://cdn.test/${n}.png`),
    );
    expect(new Set(embeds.map(({ url }) => url)).size).toBe(1);
    expect(field(embeds[0], "Attachments")).toContain("See all 5 pictures");
  });

  it("links to a video instead of putting it where a picture goes", async () => {
    const [card, ...rest] = await post({
      attachments: media(["clip.mp4", "video/mp4"]),
    });
    expect(rest).toEqual([]);
    expect(card.image).toBeUndefined();
    expect(field(card, "Attachments")).toBe(
      "[Watch the video](https://discord.com/channels/1/2/3)",
    );
  });

  it("names a Lottie sticker, which is no picture", async () => {
    const sticker = {
      name: "Wave",
      format: StickerFormatType.Lottie,
      url: "https://cdn.test/wave.json",
    };
    const [card] = await post({ stickers: new Collection([["1", sticker]]) });
    expect(card.image).toBeUndefined();
    expect(field(card, "Attachments")).toBe("Sticker: Wave");
  });

  it("shows the animation behind a Tenor link", async () => {
    const [card] = await post({ content: "https://tenor.com/view/cat-1 lol" });
    expect(card.image?.url).toBe("https://tenor.test/a.gif");
  });
});

describe("a highlight already posted", () => {
  const album = {
    attachments: media(["1.png", "image/png"], ["2.png", "image/png"]),
  };

  it("is edited, with its whole gallery, and earns no second bonus", async () => {
    await handle("Create", makeReacted([{ by: people(5) }], album));
    await handle("Create", makeReacted([{ by: people(6) }], album));
    expect(highlights.send).toHaveBeenCalledTimes(1);
    const embeds = sent(highlights.edit.mock.calls[0]);
    expect(embeds).toHaveLength(2);
    expect(field(embeds[0], "Reactions")).toContain("6 people reacted");
    expect(grantHighlightBonus).toHaveBeenCalledTimes(1);
  });

  it("follows removed reactions down", async () => {
    posts.set("400000000000000001", "900");
    await handle("Remove", makeReacted([{ by: people(3) }]));
    expect(field(sent(highlights.edit.mock.calls[0])[0], "Reactions")).toBe(
      "🔥 3\n3 people reacted",
    );
  });

  it("is never posted by a removal, not even again after it was deleted", async () => {
    await handle("Remove", makeReacted([{ by: people(8) }]));
    posts.set("400000000000000001", "900");
    highlights.fetch.mockRejectedValue(unknownMessage());
    await handle("Remove", makeReacted([{ by: people(8) }]));
    expect(highlights.send).not.toHaveBeenCalled();
  });
});
