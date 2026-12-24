// ============================================================
// statsCommands.test.ts — /leaderboard, /mentions, /heatmap, /wordcloud
// ============================================================
// The commands themselves, on a fake guild and archive; the picture is
// not drawn, its HTML is read. Their replies are public, so each is also
// checked for the channels it counts.
// ============================================================

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatInputCommandInteraction, EmbedBuilder } from "discord.js";
import {
  BOT_ID,
  GUILD_ID,
  ReadMessageHistory,
  REQUESTER_ID,
  ViewChannel,
  makeChannel,
  makeGuild,
  makeMember,
} from "#root/services/__tests__/support/fakeDiscord.ts";
import { matches } from "#root/services/__tests__/support/fakeMongo.ts";

type Row = Record<string, unknown>;

const archive = {
  rows: [] as Row[],
  queries: [] as Row[],
};
const draw = vi.fn();

vi.mock("../commandUtils.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getMongoDb: () => ({
    collection: () => ({
      aggregate: (pipeline: Row[]) => {
        archive.queries.push(pipeline[0].$match as Row);
        return { toArray: async () => archive.rows };
      },
      find: (filter: Row, options: Row) => {
        archive.queries.push(filter);
        expect(options).toEqual({ projection: { _id: 0, content: 1 } });
        return (async function* () {
          yield* archive.rows;
        })();
      },
    }),
  }),
  tryRenderHtmlToPng: draw,
}));
vi.mock("#root/services/discord/DeletedThreads.ts", () => ({
  readDeletedThreadIds: async () => ["220000000000000009"],
}));

const commands = {
  leaderboard: (await import("../leaderboard.ts")).default,
  mentions: (await import("../mentions.ts")).default,
  heatmap: (await import("../heatmap.ts")).default,
  wordcloud: (await import("../wordcloud.ts")).default,
};
const { sizeWords } = await import("../wordcloud.ts");

const PUBLIC_ID = "210000000000000001";
const STAFF_ID = "210000000000000002";
const ADULT_ID = "210000000000000003";
const DELETED_THREAD_ID = "220000000000000009";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

interface Reply {
  content?: string;
  embeds?: EmbedBuilder[];
  files?: { name: string }[];
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-06-15T19:00Z") });
  archive.rows = [];
  archive.queries = [];
  draw.mockReset();
  draw.mockResolvedValue(Buffer.from("png"));
});

afterEach(() => {
  vi.useRealTimers();
});

interface Options {
  channelId?: string;
  days?: number | null;
  /** The bot, when it is the member asked about. */
  about?: { id: string; username: string; bot: boolean };
  /** Where the command is used. */
  usedIn?: string;
}

async function run(
  name: keyof typeof commands,
  { channelId, days = null, about, usedIn = PUBLIC_ID }: Options = {},
): Promise<Reply> {
  const everyone = { [GUILD_ID]: [ViewChannel, ReadMessageHistory] };
  const requester = makeMember({ id: REQUESTER_ID, username: "ana" });
  const displayAvatarURL = () => "https://example.com/ana.png";
  Object.assign(requester.user, { displayAvatarURL });
  const guild = Object.assign(
    makeGuild({
      members: [
        Object.assign(requester, { joinedTimestamp: Date.now() - DAY }),
      ],
      channels: [
        makeChannel({ id: PUBLIC_ID, grants: everyone }),
        makeChannel({ id: ADULT_ID, nsfw: true, grants: everyone }),
        // The requester can read it; the channel the reply lands in cannot.
        makeChannel({
          id: STAFF_ID,
          grants: { [REQUESTER_ID]: [ViewChannel, ReadMessageHistory] },
        }),
      ],
    }),
    { createdTimestamp: Date.now() - 1000 * DAY },
  );
  const editReply = vi.fn(async (_reply: Reply) => {});
  await commands[name].execute({
    guild,
    guildId: GUILD_ID,
    channel: guild.channels.cache.get(usedIn),
    user: requester.user,
    client: { user: { id: BOT_ID } },
    options: {
      getUser: () => about ?? requester.user,
      getChannel: () =>
        channelId ? { id: channelId, toString: () => `<#${channelId}>` } : null,
      getInteger: (option: string) => (option === "days" ? days : null),
    },
    deferReply: async () => {},
    editReply,
  } as unknown as ChatInputCommandInteraction);
  expect(editReply).toHaveBeenCalledTimes(1);
  return editReply.mock.calls[0][0];
}

function fieldsOf(reply: Reply): Record<string, string> {
  const fields = reply.embeds?.[0].data.fields ?? [];
  return Object.fromEntries(fields.map(({ name, value }) => [name, value]));
}

const names = Object.keys(commands) as (keyof typeof commands)[];

describe("what a public answer covers", () => {
  it.each(names)("/%s counts only channels everyone can read", async (name) => {
    await run(name);
    expect(archive.queries).toHaveLength(1);
    const [query] = archive.queries;
    expect(JSON.stringify(query.$or)).toContain(PUBLIC_ID);
    expect(JSON.stringify(query)).not.toContain(STAFF_ID);
    expect(JSON.stringify(query)).not.toContain(ADULT_ID);
    expect(query).toMatchObject({
      guildId: GUILD_ID,
      isDeleted: { $ne: true },
      system: { $ne: true },
    });
  });

  it.each(names)("/%s leaves out what a deleted thread held", async (name) => {
    await run(name);
    const [{ $or: places }] = archive.queries;
    const inThread = { type: 11, parentId: PUBLIC_ID };
    const covers = (channelId: string) =>
      matches({ channelId, channel: inThread }, { $or: places });
    expect(covers("220000000000000008")).toBe(true);
    expect(covers(DELETED_THREAD_ID)).toBe(false);
  });

  it.each(["leaderboard", "mentions", "heatmap"] as const)(
    "/%s refuses a channel not everyone can read",
    async (name) => {
      const reply = await run(name, { channelId: STAFF_ID });
      expect(reply.content).toMatch(/everyone here can read/);
      expect(archive.queries).toEqual([]);

      await run(name, { channelId: PUBLIC_ID });
      expect(archive.queries[0].channelId).toBe(PUBLIC_ID);
    },
  );

  it.each(["leaderboard", "mentions", "heatmap"] as const)(
    "/%s counts an age-restricted channel only when asked in one",
    async (name) => {
      const reply = await run(name, { channelId: ADULT_ID });
      expect(reply.content).toMatch(/ask in an age-restricted channel/);
      expect(archive.queries).toEqual([]);

      await run(name, { channelId: ADULT_ID, usedIn: ADULT_ID });
      expect(archive.queries[0].channelId).toBe(ADULT_ID);
    },
  );

  it.each(["heatmap", "wordcloud"] as const)(
    "/%s shows what a bot wrote when the bot is asked about",
    async (name) => {
      const about = { id: BOT_ID, username: "Lupos", bot: true };
      await run(name, { about });
      expect(archive.queries[0]["author.id"]).toBe(BOT_ID);
      expect(archive.queries[0]).not.toHaveProperty("author.bot");
    },
  );

  it.each(["leaderboard", "mentions", "heatmap"] as const)(
    "/%s says so where the channel is chosen",
    (name) => {
      const options = commands[name].data.toJSON().options ?? [];
      const channel = options.find((option) => option.name === "channel");
      expect(channel?.description).toContain("all public channels");
    },
  );
});

describe("/leaderboard", () => {
  it("ranks people, totals what they wrote, and counts no bot", async () => {
    archive.rows = [
      { _id: "2", username: "ben", count: 9 },
      { _id: "3", username: "cat", count: 1 },
    ];
    const reply = await run("leaderboard");
    expect(archive.queries[0]["author.bot"]).toEqual({ $in: [false, null] });
    const { description } = reply.embeds![0].data;
    expect(description).toContain("**Total Messages:** 10");
    const text = JSON.stringify(reply.embeds?.[0].data);
    expect(text).toContain("ben - **9 messages**");
    expect(text).toContain("cat - **1 message**");
    expect(text).toContain("**Average Messages/User:** 5.0");
  });
});

describe("/mentions", () => {
  it("shares out the mentions by others, and says replies count", async () => {
    archive.rows = [
      { _id: "2", username: "ben", count: 3 },
      { _id: "3", username: "cat", count: 1 },
    ];
    const reply = await run("mentions");
    expect(archive.queries[0]["author.id"]).toEqual({ $ne: REQUESTER_ID });
    expect(reply.embeds?.[0].data.description).toMatch(
      /Total Mentions:\*\* 4\n.*reply that pings them/,
    );
    expect(fieldsOf(reply)["Top Mentioners"]).toContain(
      "ben - **3** mentions (75.0%)",
    );
    expect(fieldsOf(reply)["Top Mentioners"]).toContain(
      "cat - **1** mention (25.0%)",
    );
  });
});

describe("/heatmap", () => {
  beforeEach(() => {
    archive.rows = [
      {
        year: 2026,
        month: 3,
        day: 1,
        block: 41,
        count: 48,
        firstTimestamp: Date.now() - DAY / 2,
      },
    ];
  });

  it("averages over a chosen period whole, and over the lifetime from the join", async () => {
    const average = "📊 Average Messages/Hour";
    expect(fieldsOf(await run("heatmap", { days: 2 }))[average]).toBe("1.00");
    expect(fieldsOf(await run("heatmap"))[average]).toBe("2.00");
  });

  it.each([
    ["47 hours when the clocks went forward", "2026-03-09T19:00Z", 47],
    ["49 hours when they went back", "2026-11-02T20:00Z", 49],
  ])("two days are %s", async (_name, now, hours) => {
    vi.setSystemTime(new Date(now));
    archive.rows[0].count = hours * 3;
    const fields = fieldsOf(await run("heatmap", { days: 2 }));
    expect(fields["📊 Average Messages/Hour"]).toBe("3.00");
  });

  it("names only half hours somebody wrote in", async () => {
    const fields = fieldsOf(await run("heatmap"));
    expect(fields["⏰ Most Active Times"]).toBe("8:30 PM");
    expect(fields["🔥 Peak Activity"]).toBe("Tuesday at 8:30 PM (48 messages)");
  });

  describe("the picture", () => {
    type Shape = Record<string, string>;
    const GRAY = "#23272A";

    /** The shapes drawn, in order, and the size of the picture. */
    async function readPicture() {
      await run("heatmap");
      const [html, { height }] = draw.mock.calls.at(-1) as [
        string,
        { height: number },
      ];
      const shapesOf = (tag: string): Shape[] =>
        [...html.matchAll(new RegExp(`<${tag} ([^>]*?)/?>([^<]*)`, "g"))].map(
          ([, attributes, text]) => ({
            text,
            ...Object.fromEntries(
              [...attributes.matchAll(/([\w-]+)="([^"]*)"/g)].map(
                ([, name, value]) => [name, value],
              ),
            ),
          }),
        );
      const surface = /background: (#\w{6})/.exec(html)?.[1] ?? "";
      return {
        boxes: shapesOf("rect"),
        texts: shapesOf("text"),
        surface,
        height,
      };
    }

    const bottomOf = ({ y, height }: Shape) => Number(y) + Number(height);
    const find = (texts: Shape[], text: string) =>
      texts.find((candidate) => candidate.text === text)!;

    it("names the hour and the day of a cell where the cell stands", async () => {
      archive.rows[0].block = 40;
      const { boxes, texts } = await readPicture();
      const cell = boxes.find(({ fill }) => fill !== GRAY)!;
      expect(find(texts, "8 PM").x).toBe(cell.x);
      const row = Number(find(texts, "Tuesday").y);
      expect(row).toBeGreaterThan(Number(cell.y));
      expect(row).toBeLessThan(bottomOf(cell));
    });

    it("can be read on any page: every word stands out from its own surface", async () => {
      const luminance = (color: string) => {
        const [red, green, blue] = [1, 3, 5]
          .map((at) => Number.parseInt(color.slice(at, at + 2), 16) / 255)
          .map((part) =>
            part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4,
          );
        return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
      };
      const { texts, surface } = await readPicture();
      expect(texts.length).toBeGreaterThan(40);
      for (const { fill } of texts) {
        const contrast = (luminance(fill) + 0.05) / (luminance(surface) + 0.05);
        expect(contrast).toBeGreaterThan(7);
      }
    });

    it("explains the gray of an empty cell, apart from the colors' scale", async () => {
      const { boxes, texts } = await readPicture();
      const scale = boxes.findIndex(({ fill }) => fill === "url(#scale)");
      const key = boxes[scale - 1];
      expect(boxes[1].fill).toBe(GRAY);
      expect(key.fill).toBe(GRAY);
      const legend = texts.filter(
        ({ y }) => Number(y) > Number(key.y) && Number(y) < bottomOf(key),
      );
      expect(legend.map(({ text }) => text)).toEqual([
        "Messages",
        "0",
        "1",
        "48",
      ]);
    });

    it("keeps the legends clear of the grids, and is as high as it needs", async () => {
      const oneYear = await readPicture();
      const { boxes, texts, height } = oneYear;
      const words = texts.filter(({ text }) => text === "Messages");
      const legendTop = Number(words[0].y) - 28;
      const week = boxes.slice(0, 7 * 48);
      expect(Math.max(...week.map(bottomOf))).toBeLessThan(legendTop);

      const lowest = Math.max(...boxes.map(bottomOf));
      expect(height).toBeGreaterThan(lowest);
      expect(height).toBeLessThan(lowest + 40);
      archive.rows.push({ ...archive.rows[0], year: 2024 });
      expect((await readPicture()).height).toBeGreaterThan(height);
    });
  });

  it("answers in words when the picture cannot be drawn", async () => {
    draw.mockResolvedValue(null);
    const reply = await run("heatmap");
    expect(reply.files).toEqual([]);
    expect(reply.embeds?.[0].data.image?.url).toBeUndefined();
    expect(reply.embeds?.[0].data.description).toContain("could not be drawn");
    expect(fieldsOf(reply)["💬 Total Messages"]).toBe("48");
  });
});

describe("/wordcloud", () => {
  const MANY =
    "apple banana cherry damson elder feijoa guava hazel iceberg jicama";
  const say = (...contents: string[]) => {
    archive.rows = contents.map((content) => ({ content }));
  };

  it("draws the words, measured in the font they are drawn with", async () => {
    say(MANY, `${MANY} apple`, "!play something", "https://a.test/link", "ok");
    const reply = await run("wordcloud", { days: 7 });
    expect(reply.files).toHaveLength(1);
    expect(reply.content).toMatch(/^.*\nBased on 2 messages from \w+ \d+, /);
    const [html] = draw.mock.calls[0] as [string];
    expect(html).toContain(".font(font)");
    expect(html).toContain(".fontWeight('bold')");
    expect(html).toContain(".style('font-family', font)");
    expect(html).toContain(".style('font-weight', 'bold')");
    expect(html).toContain("Liberation Sans");
  });

  it("names a few words in text instead of drawing them", async () => {
    say("pizza pizza tonight");
    const reply = await run("wordcloud");
    expect(draw).not.toHaveBeenCalled();
    expect(reply.files).toBeUndefined();
    expect(reply.content).toContain("Based on 1 message from");
    expect(reply.content).toContain("pizza ×2, tonight ×1");
  });

  it("names them when the picture cannot be drawn, too", async () => {
    say(MANY);
    draw.mockResolvedValue(null);
    expect((await run("wordcloud")).content).toContain("apple ×1, banana ×1");
  });

  it("draws words in any script, with a font that has their letters", async () => {
    say(MANY, "天気 天気");
    await run("wordcloud");
    expect(draw.mock.calls[0][0]).toContain("天気");
    expect(draw.mock.calls[0][0]).toContain("Noto Sans CJK");
  });

  it("says when there is nothing", async () => {
    say("!roll", "ok");
    expect((await run("wordcloud")).content).toMatch(/^No words found for ana/);
  });
});

describe("sizeWords", () => {
  const words = (...values: number[]) =>
    values.map((value, index) => ({ text: `word${index}`, value }));

  it("gives words used equally often one size, smaller the more there are", () => {
    const few = sizeWords(words(3, 3)).map(({ size }) => size);
    const many = sizeWords(words(...Array<number>(150).fill(1)));
    expect(few).toEqual([58, 58]);
    expect(new Set(many.map(({ size }) => size)).size).toBe(1);
    expect(many[0].size).toBeGreaterThan(16);
    expect(many[0].size).toBeLessThan(58);
  });

  it("spans the whole range otherwise", () => {
    const [most, middle, least] = sizeWords(words(100, 10, 1));
    expect([most.size, middle.size, least.size]).toEqual([100, 58, 16]);
  });
});
