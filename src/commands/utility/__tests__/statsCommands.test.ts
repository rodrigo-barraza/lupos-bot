// ============================================================
// statsCommands.test.ts — /leaderboard, /mentions, /heatmap, /wordcloud
// ============================================================
// The commands themselves, on a fake guild and archive; the picture is
// not drawn, its HTML is read. Their replies are public, so each is also
// checked for the channels it counts.
// ============================================================

import { beforeEach, describe, expect, it, vi } from "vitest";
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

const commands = {
  leaderboard: (await import("../leaderboard.ts")).default,
  mentions: (await import("../mentions.ts")).default,
  heatmap: (await import("../heatmap.ts")).default,
  wordcloud: (await import("../wordcloud.ts")).default,
};
const { sizeWords } = await import("../wordcloud.ts");

const PUBLIC_ID = "210000000000000001";
const STAFF_ID = "210000000000000002";
const DAY = 24 * 60 * 60 * 1000;

interface Reply {
  content?: string;
  embeds?: EmbedBuilder[];
  files?: { name: string }[];
}

beforeEach(() => {
  archive.rows = [];
  archive.queries = [];
  draw.mockReset();
  draw.mockResolvedValue(Buffer.from("png"));
});

async function run(
  name: keyof typeof commands,
  { channelId, days = null }: { channelId?: string; days?: number | null } = {},
): Promise<Reply> {
  const requester = makeMember({ id: REQUESTER_ID, username: "ana" });
  const guild = Object.assign(
    makeGuild({
      members: [
        Object.assign(requester, { joinedTimestamp: Date.now() - DAY }),
      ],
      channels: [
        makeChannel({
          id: PUBLIC_ID,
          grants: { [GUILD_ID]: [ViewChannel, ReadMessageHistory] },
        }),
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
    user: requester.user,
    client: { user: { id: BOT_ID } },
    options: {
      getUser: () => requester.user,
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
    expect(query).toMatchObject({
      guildId: GUILD_ID,
      isDeleted: { $ne: true },
      system: { $ne: true },
    });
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
    "/%s says so where the channel is chosen",
    (name) => {
      const options = commands[name].data.toJSON().options ?? [];
      const channel = options.find((option) => option.name === "channel");
      expect(channel?.description).toContain("all public channels");
    },
  );
});

describe("/leaderboard", () => {
  it("ranks people, and counts bots in the total alone", async () => {
    archive.rows = [
      { _id: "9", username: "robot", count: 90, isBot: true },
      { _id: "2", username: "ben", count: 9, isBot: false },
      { _id: "3", username: "cat", count: 1, isBot: false },
    ];
    const reply = await run("leaderboard");
    expect(reply.embeds?.[0].data.description).toContain(
      "**Total Messages:** 100",
    );
    const text = JSON.stringify(reply.embeds?.[0].data);
    expect(text).toContain("cat - **1** message");
    expect(text).not.toContain("**1** messages");
    expect(text).not.toContain("robot");
    expect(text).toContain("**Average Messages/User:** 5.0");
  });
});

describe("/mentions", () => {
  it("shares out the mentions by others, and says replies count", async () => {
    archive.rows = [
      { _id: "2", username: "ben", count: 3, isBot: false },
      { _id: "3", username: "cat", count: 1, isBot: false },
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

  it("names only half hours somebody wrote in", async () => {
    const fields = fieldsOf(await run("heatmap"));
    expect(fields["⏰ Most Active Times"]).toBe("8:30 PM");
    expect(fields["🔥 Peak Activity"]).toBe("Tuesday at 8:30 PM (48 messages)");
  });

  it("puts each hour label at the start of its cell", async () => {
    await run("heatmap");
    const [html] = draw.mock.calls[0] as [string];
    expect(html).toContain(".attr('x', d => d.block * hourlyCellWidth)");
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
    say(MANY, `${MANY} apple`, "!play something");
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

  it("does not draw letters the font lacks, but names them", async () => {
    say("天気 天気 pizza");
    expect((await run("wordcloud")).content).toContain("天気 ×2, pizza ×1");
    say(MANY, "天気 天気");
    await run("wordcloud");
    expect(draw.mock.calls[0][0]).not.toContain("天気");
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
