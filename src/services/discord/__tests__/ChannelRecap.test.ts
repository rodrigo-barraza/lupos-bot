// "Lupos, what did I miss?" — the channel's messages since the asker
// last spoke there (their fresh ask aside), oldest first with jump
// links; never a channel they can't read.

import { describe, expect, it, vi, beforeEach } from "vitest";
import { Collection } from "discord.js";

const visible = vi.hoisted(() => ({ channelIds: [] as string[] }));
vi.mock("../ChannelVisibility.ts", () => ({
  HIDDEN_CHANNEL_ERROR: "Lupos can't look into a channel you can't see.",
  computeVisibleChannels: () => ({
    channelIds: visible.channelIds,
    threadIds: [],
  }),
}));

const { channelRecap, RECAP_LIMITS } = await import("../ChannelRecap.ts");

const GUILD_ID = "609471635308937237";
const CHANNEL_ID = "762734438375096380";
const ASKER_ID = "166745313258897409";
const NOW = Date.parse("2026-12-11T20:00:00Z");
const minutesAgo = (minutes: number) => NOW - minutes * 60_000;

let nextId = 1000;
function message(authorId: string, name: string, content: string, at: number) {
  const id = `15600000000000${nextId++}`;
  return {
    id,
    author: { id: authorId, username: name, bot: false },
    member: { displayName: name },
    content,
    cleanContent: content,
    createdTimestamp: at,
    reference: null,
    attachments: new Collection(),
    reactions: { cache: new Collection() },
    system: false,
    url: `https://discord.com/channels/${GUILD_ID}/${CHANNEL_ID}/${id}`,
  };
}

function scene(oldestFirst: ReturnType<typeof message>[]) {
  const newestFirst = [...oldestFirst].reverse();
  const fetch = vi.fn(async ({ before }: { before?: string }) => {
    const start = before
      ? newestFirst.findIndex((m) => m.id === before) + 1
      : 0;
    return new Collection(
      newestFirst.slice(start, start + 100).map((m) => [m.id, m]),
    );
  });
  const channel = {
    id: CHANNEL_ID,
    name: "politics",
    isTextBased: () => true,
    messages: { fetch },
  };
  const guild = {
    id: GUILD_ID,
    channels: { cache: new Map([[CHANNEL_ID, channel]]) },
    members: { cache: new Map([[ASKER_ID, { id: ASKER_ID }]]) },
  };
  const client = { guilds: { cache: new Map([[GUILD_ID, guild]]) } };
  return { client: client as never, fetch };
}

const ask = {
  guildId: GUILD_ID,
  channelId: CHANNEL_ID,
  requesterUserId: ASKER_ID,
};

beforeEach(() => {
  visible.channelIds = [CHANNEL_ID];
});

describe("a catch-up", () => {
  it("lists what came after the asker last spoke, oldest first, their fresh ask aside", async () => {
    const { client } = scene([
      message("1", "kash", "before they left", minutesAgo(300)),
      message(ASKER_ID, "rod.dev", "brb", minutesAgo(240)),
      message("1", "kash", "raid moved to 9", minutesAgo(120)),
      message("2", "nima", "9 works", minutesAgo(60)),
      message(ASKER_ID, "rod.dev", "lupos what did I miss", minutesAgo(1)),
    ]);
    const { status, body } = await channelRecap(client, ask, NOW);
    expect(status).toBe(200);
    const contents = (body.messages as { content: string }[]).map(
      (m) => m.content,
    );
    expect(contents).toEqual([
      "raid moved to 9",
      "9 works",
      "lupos what did I miss",
    ]);
    expect(body.sinceYourLastMessage).toMatchObject({
      time: new Date(minutesAgo(240)).toISOString(),
    });
    expect((body.messages as { url: string }[])[0].url).toContain(CHANNEL_ID);
  });

  it("takes the last N hours when asked", async () => {
    const { client } = scene([
      message("1", "kash", "old", minutesAgo(200)),
      message(ASKER_ID, "rod.dev", "brb", minutesAgo(100)),
      message("2", "nima", "new", minutesAgo(30)),
    ]);
    const { body } = await channelRecap(client, { ...ask, hours: 3 }, NOW);
    expect(
      (body.messages as { content: string }[]).map((m) => m.content),
    ).toEqual(["brb", "new"]);
    expect(body.sinceYourLastMessage).toBeUndefined();
  });

  it("reads at most RECAP_LIMITS.maxMessages and says it stopped short", async () => {
    const many = Array.from({ length: RECAP_LIMITS.maxMessages + 50 }, (_, i) =>
      message("1", "kash", `m${i}`, minutesAgo(400 - i)),
    );
    const { client, fetch } = scene(many);
    const { body } = await channelRecap(client, { ...ask, hours: 72 }, NOW);
    expect(body.count).toBe(RECAP_LIMITS.maxMessages);
    expect(body.truncated).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("refuses a channel the asker can't read", async () => {
    visible.channelIds = [];
    const { client, fetch } = scene([
      message("1", "kash", "secret", minutesAgo(5)),
    ]);
    const { status, body } = await channelRecap(client, ask, NOW);
    expect(status).toBe(403);
    expect(body.error).toContain("can't see");
    expect(fetch).not.toHaveBeenCalled();
  });
});
