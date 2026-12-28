// ============================================================
// GuildRoutes.agentActions.test.ts — the HTTP adapters, end to end
// ============================================================
// The real GuildRoutes router on a real Express app, called over HTTP:
// status codes and bodies are what tools-service will see. Discord is
// mocked discord.js objects, Mongo an in-memory fake; the gold logic is
// mocked here (luposAgentGold.test.ts covers it). The whole-guild stats
// routes are checked for the requester's channel scope only.
// ============================================================

import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ChannelType, Collection, ReactionType } from "discord.js";
import { createFakeDb } from "#root/services/__tests__/support/fakeMongo.ts";
import {
  BOT_ID,
  CHANNEL_ID,
  FOREIGN_CHANNEL_ID,
  GUILD_ID,
  MEMBER_FLAGS,
  MESSAGE_ID,
  PinMessages,
  OTHER_GUILD_ID,
  REQUESTER_ID,
  STRANGER_ID,
  conversationBody,
  makeChannel,
  makeClient,
  makeGuild,
  makeScene,
} from "#root/services/__tests__/support/fakeDiscord.ts";

const fakeDb = createFakeDb();
let currentClient: unknown = null;

vi.mock("../../wrappers/DiscordWrapper.ts", () => ({
  default: { getClient: () => currentClient },
  isMessageContentWithheld: () => false,
}));
vi.mock("../../config.ts", () => ({
  default: {
    GUILD_ID_CLOCK_CREW: "100000000000000001",
    GUILD_ID_PRIMARY: "100000000000000001",
  },
}));
vi.mock("../../services/MongoService.ts", () => ({
  default: { getDb: () => fakeDb, getClient: () => undefined },
}));
vi.mock("../../services/DmCampaignService.ts", () => ({ default: {} }));
vi.mock("../../services/PrismService.ts", () => ({ default: {} }));
vi.mock("../../commands/utility/commandUtils.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getMongoDb: () => fakeDb,
}));
const luposGiveGold = vi.fn();
const luposMugGold = vi.fn();
vi.mock("../../commands/utility/gold/luposAgentGold.ts", () => ({
  luposGetGoldBalance: vi.fn(),
  luposGiveGold,
  luposMugGold,
}));

const { default: guildRoutes } = await import("#root/routes/GuildRoutes.ts");
const { resetActionCooldowns } =
  await import("#root/services/DiscordActionService.ts");
const { resetPinCooldown } = await import("#root/services/LuposPinService.ts");
const { default: DiscordUtilityService } =
  await import("#root/services/DiscordUtilityService.ts");

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/", guildRoutes);
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://localhost:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  fakeDb.reset();
  resetActionCooldowns();
  resetPinCooldown();
  luposGiveGold.mockReset();
  luposMugGold.mockReset();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Installs a scene's client as the bot's (always "ready"). */
function useScene(scene: { client: object }) {
  currentClient = { ...scene.client, isReady: () => true };
  return scene;
}

async function call(method: "GET" | "POST", path: string, body?: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}

describe("GET /guild/visible-channels", () => {
  it("returns the member's readable channels and threads", async () => {
    useScene(makeScene());
    const result = await call(
      "GET",
      `/guild/visible-channels?guildId=${GUILD_ID}&userId=${REQUESTER_ID}`,
    );
    expect(result).toEqual({
      status: 200,
      body: {
        guildId: GUILD_ID,
        userId: REQUESTER_ID,
        channelIds: [CHANNEL_ID],
        threadIds: [],
      },
    });
  });

  it("without userId answers for @everyone (userId: null)", async () => {
    useScene(makeScene());
    const result = await call(
      "GET",
      `/guild/visible-channels?guildId=${GUILD_ID}`,
    );
    expect(result.status).toBe(200);
    // The scene grants nothing to @everyone.
    expect(result.body).toEqual({
      guildId: GUILD_ID,
      userId: null,
      channelIds: [],
      threadIds: [],
    });
  });

  it("404s an unknown guild or member, 400s malformed ids", async () => {
    useScene(makeScene());
    expect(
      (await call("GET", `/guild/visible-channels?guildId=${OTHER_GUILD_ID}`))
        .status,
    ).toBe(404);
    const stranger = await call(
      "GET",
      `/guild/visible-channels?guildId=${GUILD_ID}&userId=${STRANGER_ID}`,
    );
    expect(stranger.status).toBe(404);
    expect(stranger.body.error).toEqual(expect.any(String));
    expect(
      (await call("GET", "/guild/visible-channels?guildId=abc")).status,
    ).toBe(400);
    expect(
      (
        await call(
          "GET",
          `/guild/visible-channels?guildId=${GUILD_ID}&userId=me`,
        )
      ).status,
    ).toBe(400);
  });
});

describe("POST /guild/react", () => {
  it("asks for what is missing when nothing is sent", async () => {
    expect(await call("POST", "/guild/react")).toEqual({
      status: 400,
      body: { error: "channelId, messageId, and emoji are required" },
    });
  });

  function reactScene() {
    const scene = makeScene();
    const message = {
      id: MESSAGE_ID,
      reactions: { cache: { find: () => undefined } },
      react: vi.fn(async () => undefined),
    };
    scene.channel.messages.fetch.mockResolvedValue(message as never);
    const foreignChannel = makeChannel({
      id: FOREIGN_CHANNEL_ID,
      guildId: OTHER_GUILD_ID,
      grants: { [REQUESTER_ID]: MEMBER_FLAGS },
    });
    const otherGuild = makeGuild({
      id: OTHER_GUILD_ID,
      channels: [foreignChannel],
    });
    useScene({ client: makeClient([scene.guild, otherGuild]) });
    return { ...scene, message };
  }

  it("refuses a channel outside scopeGuildId with 403 { ok:false, error } — and spends no cooldown", async () => {
    const { message } = reactScene();
    const refused = await call("POST", "/guild/react", {
      channelId: FOREIGN_CHANNEL_ID,
      messageId: MESSAGE_ID,
      emoji: "👍",
      scopeGuildId: GUILD_ID,
      requesterUserId: REQUESTER_ID,
    });
    expect(refused).toEqual({
      status: 403,
      body: {
        ok: false,
        error: "Lupos can only reach into the server this conversation is in.",
      },
    });

    const allowed = await call("POST", "/guild/react", {
      guildId: GUILD_ID,
      channelId: CHANNEL_ID,
      messageId: MESSAGE_ID,
      emoji: "👍",
      scopeGuildId: GUILD_ID,
      requesterUserId: REQUESTER_ID,
    });
    expect(allowed).toEqual({ status: 200, body: { success: true } });
    expect(message.react).toHaveBeenCalledWith("👍");
  });

  it("takes one reaction each two seconds, and says how long is left", async () => {
    const at = Date.now() + 5_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(at);
    vi.spyOn(DiscordUtilityService, "syncReactionsToMongo").mockResolvedValue(
      undefined,
    );
    reactScene();
    const react = () =>
      call("POST", "/guild/react", {
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        messageId: MESSAGE_ID,
        emoji: "👍",
        requesterUserId: REQUESTER_ID,
      });
    expect((await react()).status).toBe(200);
    clock.mockReturnValue(at + 500);
    expect(await react()).toEqual({
      status: 429,
      body: { error: "Rate limited", retryAfterMs: 1500 },
    });
    clock.mockReturnValue(at + 2000);
    expect((await react()).status).toBe(200);
  });

  it("leaves the archive's copy to the write that outlasts a stall", async () => {
    // Past the endpoint's two seconds between reactions.
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_000);
    const sync = vi
      .spyOn(DiscordUtilityService, "syncReactionsToMongo")
      .mockResolvedValue(undefined);
    const { message } = reactScene();
    await call("POST", "/guild/react", {
      guildId: GUILD_ID,
      channelId: CHANNEL_ID,
      messageId: MESSAGE_ID,
      emoji: "👍",
      scopeGuildId: GUILD_ID,
      requesterUserId: REQUESTER_ID,
    });
    expect(sync).toHaveBeenCalledExactlyOnceWith(message, undefined);
  });
});

describe("POST /gold/give, /gold/mug", () => {
  it("maps a spent requester allowance to 429 { ok:false, error }", async () => {
    useScene(makeScene());
    luposGiveGold.mockResolvedValue({
      ok: false,
      reason: "requester_cap",
      summary: "You've already had Lupos move gold 5 times today",
    });
    const result = await call("POST", "/gold/give", {
      guildId: GUILD_ID,
      targetUserId: STRANGER_ID,
      amount: 3,
      requesterUserId: REQUESTER_ID,
      scopeGuildId: GUILD_ID,
    });
    expect(result).toEqual({
      status: 429,
      body: {
        ok: false,
        error: "You've already had Lupos move gold 5 times today",
      },
    });
    expect(luposGiveGold).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      STRANGER_ID,
      3,
      undefined,
      REQUESTER_ID,
    );
  });

  it("passes other results through unchanged (200)", async () => {
    useScene(makeScene());
    const mugged = {
      ok: true,
      outcome: "hoarded",
      amount: 2,
      summary: "Mugged 2g",
    };
    luposMugGold.mockResolvedValue(mugged);
    const result = await call("POST", "/gold/mug", {
      guildId: GUILD_ID,
      channelId: CHANNEL_ID,
      targetUserId: STRANGER_ID,
      requesterUserId: REQUESTER_ID,
    });
    expect(result).toEqual({ status: 200, body: mugged });

    luposGiveGold.mockResolvedValue({
      ok: false,
      reason: "daily_cap",
      summary: "Already gifted",
    });
    const capped = await call("POST", "/gold/give", {
      guildId: GUILD_ID,
      targetUserId: STRANGER_ID,
    });
    expect(capped.status).toBe(200);
  });

  it("refuses a guildId outside scopeGuildId (403) and a malformed requester (400)", async () => {
    useScene(makeScene());
    const outOfScope = await call("POST", "/gold/mug", {
      guildId: OTHER_GUILD_ID,
      targetUserId: STRANGER_ID,
      scopeGuildId: GUILD_ID,
    });
    expect(outOfScope.status).toBe(403);
    expect(outOfScope.body.ok).toBe(false);
    const malformed = await call("POST", "/gold/give", {
      guildId: GUILD_ID,
      targetUserId: STRANGER_ID,
      requesterUserId: "someone",
    });
    expect(malformed.status).toBe(400);
    expect(luposGiveGold).not.toHaveBeenCalled();
    expect(luposMugGold).not.toHaveBeenCalled();
  });
});

describe("agent action routes", () => {
  it("POST /guild/poll → 200 { ok, messageId, url }", async () => {
    useScene(makeScene());
    const result = await call(
      "POST",
      "/guild/poll",
      conversationBody({ question: "Raid tonight?", answers: ["Yes", "No"] }),
    );
    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      ok: true,
      messageId: "600000000000000001",
      url: expect.stringContaining(CHANNEL_ID),
    });
  });

  it("POST /guild/poll outside the conversation's guild → 403 { ok:false, error }", async () => {
    useScene(makeScene());
    const result = await call(
      "POST",
      "/guild/poll",
      conversationBody({
        guildId: OTHER_GUILD_ID,
        question: "q",
        answers: ["a", "b"],
      }),
    );
    expect(result.status).toBe(403);
    expect(result.body).toEqual({
      ok: false,
      error: expect.stringContaining("server this conversation"),
    });
  });

  it("POST /guild/thread → 200 { ok, threadId, url }", async () => {
    useScene(makeScene());
    const result = await call(
      "POST",
      "/guild/thread",
      conversationBody({ name: "Loot talk" }),
    );
    expect(result).toEqual({
      status: 200,
      body: {
        ok: true,
        threadId: "500000000000000002",
        url: expect.any(String),
      },
    });
  });

  it("POST /guild/pin and /guild/unpin → 200", async () => {
    const mayPin = [...MEMBER_FLAGS, PinMessages];
    useScene(makeScene({ botFlags: mayPin, requesterFlags: mayPin }));
    expect(
      await call(
        "POST",
        "/guild/pin",
        conversationBody({ messageId: MESSAGE_ID }),
      ),
    ).toEqual({
      status: 200,
      body: {
        ok: true,
        messageId: MESSAGE_ID,
        url: expect.any(String),
        replacedPrevious: false,
      },
    });
    expect(await call("POST", "/guild/unpin", conversationBody())).toEqual({
      status: 200,
      body: { ok: true, unpinned: true },
    });
  });

  it("POST /guild/nickname → 200 { ok, nickname }; again within 10 min → 429", async () => {
    useScene(makeScene());
    expect(
      await call(
        "POST",
        "/guild/nickname",
        conversationBody({ nickname: "Lupin" }),
      ),
    ).toEqual({
      status: 200,
      body: { ok: true, nickname: "Lupin" },
    });
    const again = await call(
      "POST",
      "/guild/nickname",
      conversationBody({ nickname: "Lupo" }),
    );
    expect(again.status).toBe(429);
    expect(again.body.ok).toBe(false);
  });

  it("reminders: schedule, list, cancel", async () => {
    useScene(makeScene());
    const created = await call(
      "POST",
      "/guild/reminders",
      conversationBody({ text: "check the oven", delayMinutes: 15 }),
    );
    expect(created.status).toBe(200);
    const reminder = created.body.reminder as {
      id: string;
      channelId: string;
      text: string;
    };
    expect(reminder).toMatchObject({
      channelId: CHANNEL_ID,
      text: "check the oven",
    });

    const listed = await call(
      "GET",
      `/guild/reminders?guildId=${GUILD_ID}&requesterUserId=${REQUESTER_ID}`,
    );
    expect(listed).toEqual({
      status: 200,
      body: { ok: true, reminders: [reminder] },
    });

    const otherPerson = await call(
      "GET",
      `/guild/reminders?guildId=${GUILD_ID}&requesterUserId=${STRANGER_ID}`,
    );
    expect(otherPerson.body).toEqual({ ok: true, reminders: [] });

    const cancelled = await call(
      "POST",
      "/guild/reminders/cancel",
      conversationBody({ reminderId: reminder.id }),
    );
    expect(cancelled).toEqual({
      status: 200,
      body: { ok: true, reminder: { ...reminder, status: "cancelled" } },
    });

    const missing = await call(
      "POST",
      "/guild/reminders/cancel",
      conversationBody({ reminderId: "nope" }),
    );
    expect(missing.status).toBe(404);
    expect(missing.body.ok).toBe(false);
  });

  it("a bad reminder time is a 400 the model can act on", async () => {
    useScene(makeScene());
    const result = await call(
      "POST",
      "/guild/reminders",
      conversationBody({ text: "x", dueAt: "2026-09-23 10:00" }),
    );
    expect(result.status).toBe(400);
    expect(result.body.error).toMatch(/ISO 8601/);
  });
});

describe("POST /guild/react on a message that has the reaction", () => {
  /** A thumbs up by these users; Discord names a hundred at a time. */
  function thumbsUp(normal: string[], burst: string[] = []) {
    const fetchUsers = async ({
      type,
      limit = 100,
      after = "",
    }: { type?: ReactionType; limit?: number; after?: string } = {}) => {
      const ids = (type === ReactionType.Super ? burst : normal)
        .filter((id) => id > after)
        .slice(0, limit);
      return new Collection(ids.map((id) => [id, { id }]));
    };
    return {
      emoji: { name: "👍", id: null },
      count: normal.length + burst.length,
      countDetails: { normal: normal.length, burst: burst.length },
      users: { cache: new Collection(), fetch: fetchUsers },
    };
  }

  let now = Date.now();
  beforeEach(() => {
    // Past the endpoint's two seconds between reactions.
    now += 60_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
  });
  const others = Array.from({ length: 130 }, (_, index) =>
    String(100000000000000000n + BigInt(index)),
  );

  it.each([
    ["after a hundred others", thumbsUp([...others, BOT_ID])],
    ["with a super reaction", thumbsUp(others, [BOT_ID])],
  ])("does not react again when it did %s (409)", async (_name, reaction) => {
    const react = vi.fn();
    const message = {
      id: MESSAGE_ID,
      reactions: { cache: new Collection([["0", reaction]]) },
      react,
    };
    const scene = makeScene();
    scene.channel.messages.fetch.mockResolvedValue(message as never);
    useScene(scene);
    const again = { channelId: CHANNEL_ID, messageId: MESSAGE_ID, emoji: "👍" };
    expect(await call("POST", "/guild/react", again)).toEqual({
      status: 409,
      body: { alreadyReacted: true },
    });
    expect(react).not.toHaveBeenCalled();
  });
});

describe("whole-guild stats routes with a requesterUserId", () => {
  const STAFF_ID = "200000000000000077";

  /** #general the requester reads, #staff they cannot. */
  function statsScene() {
    const scene = makeScene();
    const staff = makeChannel({
      id: STAFF_ID,
      name: "staff",
      grants: { [REQUESTER_ID]: [] },
    });
    scene.guild.channels.cache.set(staff.id, staff);
    useScene(scene);
    return scene;
  }

  function messages() {
    return fakeDb.collection("Messages");
  }

  /** The $match of the first recorded aggregate. */
  function matched() {
    const [pipeline] = messages().aggregatePipelines;
    return (pipeline[0] as { $match: Record<string, unknown> }).$match;
  }

  it("word frequencies never surface words from channels the requester cannot read", async () => {
    statsScene();
    const author = { id: STRANGER_ID, username: "someone" };
    messages().documents.push(
      {
        guildId: GUILD_ID,
        channelId: CHANNEL_ID,
        author,
        content: "pizza pizza tonight",
        createdTimestamp: Date.now(),
      },
      {
        guildId: GUILD_ID,
        channelId: STAFF_ID,
        author,
        content: "banhammer banhammer",
        createdTimestamp: Date.now(),
      },
    );
    const path = `/guild/word-frequencies?guildId=${GUILD_ID}&userId=${STRANGER_ID}&days=7`;
    const words = (result: { body: Record<string, unknown> }) =>
      (result.body.words as { text: string }[]).map((word) => word.text);

    const scoped = await call("GET", `${path}&requesterUserId=${REQUESTER_ID}`);
    expect(scoped.status).toBe(200);
    expect(words(scoped)).toContain("pizza");
    expect(words(scoped)).not.toContain("banhammer");
    expect(scoped.body.totalMessages).toBe(1);

    // Without a requester (the owner, outside Discord): as before.
    expect(words(await call("GET", path))).toContain("banhammer");
  });

  it("counts a thread that left the cache for whoever can read its channel", async () => {
    statsScene();
    const threadIn = (parentId: string, id: string) => ({
      id,
      parentId,
      type: ChannelType.PublicThread,
    });
    const written = {
      guildId: GUILD_ID,
      author: { id: STRANGER_ID },
      createdTimestamp: Date.now(),
    };
    messages().documents.push(
      {
        ...written,
        channelId: "81",
        channel: threadIn(CHANNEL_ID, "81"),
        content: "pizza",
      },
      {
        ...written,
        channelId: "82",
        channel: threadIn(STAFF_ID, "82"),
        content: "banhammer",
      },
    );
    const path = `/guild/word-frequencies?guildId=${GUILD_ID}&userId=${STRANGER_ID}&days=7`;
    const { body } = await call(
      "GET",
      `${path}&requesterUserId=${REQUESTER_ID}`,
    );
    expect(body).toMatchObject({
      totalMessages: 1,
      words: [{ text: "pizza", value: 1 }],
    });
  });

  it.each(["", `&requesterUserId=${REQUESTER_ID}`])(
    "counts nothing saved in a thread after it was deleted (%s)",
    async (asked) => {
      statsScene();
      const thread = {
        id: "81",
        parentId: CHANNEL_ID,
        type: ChannelType.PublicThread,
      };
      const written = {
        guildId: GUILD_ID,
        author: { id: STRANGER_ID },
        createdTimestamp: Date.now(),
        content: "pizza",
      };
      messages().documents.push({
        ...written,
        channelId: "81",
        channel: thread,
      });
      const path = `/guild/word-frequencies?guildId=${GUILD_ID}&userId=${STRANGER_ID}&days=7${asked}`;
      expect((await call("GET", path)).body.totalMessages).toBe(1);

      fakeDb
        .collection("DeletedThreads")
        .documents.push({ _id: "81", guildId: GUILD_ID });
      expect((await call("GET", path)).body.totalMessages).toBe(0);
    },
  );

  it.each([
    ["leaderboard", `/guild/leaderboard?guildId=${GUILD_ID}&days=7`],
    [
      "heatmap",
      `/guild/heatmap?guildId=${GUILD_ID}&userId=${STRANGER_ID}&days=7`,
    ],
    [
      "mentions",
      `/guild/mentions?guildId=${GUILD_ID}&userId=${STRANGER_ID}&days=7`,
    ],
    ["channel-stats", `/guild/channel-stats?guildId=${GUILD_ID}&days=7`],
  ])(
    "%s aggregates only readable channels for a requester",
    async (_name, path) => {
      statsScene();
      const scoped = await call(
        "GET",
        `${path}&requesterUserId=${REQUESTER_ID}`,
      );
      expect(scoped.status).toBe(200);
      const [cached, archivedThreads] = matched().$or as Record<
        string,
        unknown
      >[];
      expect(cached).toEqual({ channelId: { $in: [CHANNEL_ID] } });
      expect(JSON.stringify(archivedThreads)).toContain(CHANNEL_ID);
      expect(JSON.stringify(archivedThreads)).not.toContain(STAFF_ID);

      fakeDb.reset();
      expect((await call("GET", path)).status).toBe(200);
      expect(matched()).not.toHaveProperty("$or");
      expect(matched()).not.toHaveProperty("channelId");
    },
  );

  it.each([
    ["leaderboard", `/guild/leaderboard?guildId=${GUILD_ID}&days=7`],
    [
      "heatmap",
      `/guild/heatmap?guildId=${GUILD_ID}&userId=${STRANGER_ID}&days=7`,
    ],
    [
      "mentions",
      `/guild/mentions?guildId=${GUILD_ID}&userId=${STRANGER_ID}&days=7`,
    ],
  ])(
    "%s refuses an explicit channel the requester cannot read (403)",
    async (_name, path) => {
      statsScene();
      const hidden = await call(
        "GET",
        `${path}&channelId=${STAFF_ID}&requesterUserId=${REQUESTER_ID}`,
      );
      expect(hidden.status).toBe(403);
      expect(hidden.body.error).toMatch(/channel you can't see/);
      expect(messages().aggregatePipelines).toHaveLength(0);

      const readable = await call(
        "GET",
        `${path}&channelId=${CHANNEL_ID}&requesterUserId=${REQUESTER_ID}`,
      );
      expect(readable.status).toBe(200);
      expect(matched().channelId).toBe(CHANNEL_ID);
    },
  );

  it("404s a requester who is not a member of the guild", async () => {
    statsScene();
    const result = await call(
      "GET",
      `/guild/channel-stats?guildId=${GUILD_ID}&requesterUserId=${STRANGER_ID}`,
    );
    expect(result.status).toBe(404);
  });
});
