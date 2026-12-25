// ============================================================
// RandomTagJob.test.ts — whom it tags, what it asks for, what it sends
// ============================================================

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Collection } from "discord.js";
import type { Client } from "discord.js";

const { config, mocks } = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  mocks: {
    fetchMessages: vi.fn(),
    startTypingInterval: vi.fn(),
    clearTypingInterval: vi.fn(),
    getChannelById: vi.fn(),
    searchMemories: vi.fn(),
    generateAgentResponse: vi.fn(),
  },
}));

vi.mock("#root/config.ts", () => ({ default: config }));
vi.mock("#root/constants.ts", () => ({
  MessageConstant: {
    customContextWhitemane: [
      { title: "Ann", keywords: "other, USER-7", description: "Likes fish." },
    ],
  },
}));
vi.mock("#root/services/DiscordUtilityService.ts", () => ({
  default: {
    fetchMessages: mocks.fetchMessages,
    startTypingInterval: mocks.startTypingInterval,
    clearTypingInterval: mocks.clearTypingInterval,
    getChannelById: mocks.getChannelById,
  },
}));
vi.mock("#root/services/PrismService.ts", () => ({
  default: {
    searchMemories: mocks.searchMemories,
    generateAgentResponse: mocks.generateAgentResponse,
  },
}));

const { default: RandomTagJob } =
  await import("#root/jobs/scheduled/RandomTagJob.ts");

const BOT_ID = "99";
const CATEGORY = "610921893071028408";
const TYPING = 42;
const MINUTE = 60_000;

const makePerson = (id: string, displayName: string) => ({
  displayName,
  user: { id, username: `user-${id}`, globalName: null },
});
const ann = makePerson("7", "Ann");
const ben = makePerson("8", "Ben");

/** Messages newest first, as Discord gives them. */
const makeMessages = (
  list: { by: string; content?: string; bot?: boolean; member?: object }[],
) =>
  new Collection(
    list.map(({ by, content = "", bot = false, member }, index) => [
      String(index),
      {
        author: { id: by, username: `user-${by}`, bot },
        member: member ?? null,
        content,
      },
    ]),
  );

const makeRoom = (messages: unknown) => ({
  type: 0,
  parentId: CATEGORY,
  messages: { fetch: vi.fn(async () => messages) },
});

/** A room where each of these people wrote something. */
const chatOf = (...people: (typeof ann)[]) =>
  makeRoom(
    makeMessages(people.map((member) => ({ by: member.user.id, member }))),
  );

const send = vi.fn();
let printed: string[];

function makeClient(rooms: object[]) {
  const channels = new Collection(rooms.map((room, i) => [String(i), room]));
  return {
    user: { id: BOT_ID },
    guilds: { cache: new Map([["1", { channels: { cache: channels } }]]) },
  } as unknown as Client;
}

/** Runs the first round, ten seconds after the start. */
async function firstRound(client: Client, guildId = "1") {
  RandomTagJob.startJob({ client, guildId, channelId: "20" });
  await vi.advanceTimersByTimeAsync(10_000);
}

const request = () => mocks.generateAgentResponse.mock.calls[0][0];

/** The random numbers of the next draws; 0 after them. */
function draw(...numbers: number[]) {
  for (const number of numbers) {
    vi.mocked(Math.random).mockReturnValueOnce(number);
  }
}

beforeEach(() => {
  printed = [];
  vi.useFakeTimers({ now: new Date("2026-01-05T12:00:00Z") });
  vi.spyOn(Math, "random").mockReturnValue(0);
  vi.spyOn(console, "info").mockImplementation((line: string) => {
    printed.push(line);
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  for (const key of Object.keys(config)) delete config[key];
  for (const mock of [...Object.values(mocks), send]) mock.mockReset();
  mocks.getChannelById.mockReturnValue({ send });
  mocks.fetchMessages.mockResolvedValue(new Collection());
  mocks.startTypingInterval.mockResolvedValue(TYPING);
  mocks.searchMemories.mockResolvedValue({ memories: [] });
  mocks.generateAgentResponse.mockResolvedValue({ text: " hey <@7> " });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a round", () => {
  it("tags whoever wrote lately, and sends what came back", async () => {
    await firstRound(makeClient([chatOf(ann)]));
    expect(send).toHaveBeenCalledExactlyOnceWith("hey <@7>");
    expect(mocks.clearTypingInterval).toHaveBeenCalledExactlyOnceWith(TYPING);
    // A "=" line names the function that logged it.
    const log = printed.join("\n");
    expect(log).toContain(
      "=randomTag\n[RandomTagJob] 🎯 Targeting: Ann [pool: 1 active users]",
    );
    expect(log).toContain(
      "=randomTag\n[RandomTagJob] ✅ Sent message tagging Ann: hey <@7>...",
    );
  });

  it("puts in front the tags the answer left out", async () => {
    draw(0, 0.9);
    await firstRound(makeClient([chatOf(ann, ben)]));
    expect(send).toHaveBeenCalledWith("<@8> hey <@7>");
  });

  it("picks three different people, drawing again on a repeat", async () => {
    const crowd = ["7", "8", "9", "10"].map((id) => makePerson(id, `P${id}`));
    draw(0.5, 0.5, 0, 0.75);
    await firstRound(makeClient([chatOf(...crowd)]));
    expect(request().agentContext.participantUserIds).toEqual(["9", "7", "10"]);
  });

  it("looks only in text channels of its categories, past ones it cannot read", async () => {
    const closed = makeRoom(null);
    closed.messages.fetch.mockRejectedValue(new Error("Missing Access"));
    const elsewhere = { ...chatOf(ben), parentId: "5" };
    const voice = { ...chatOf(ben), type: 2 };
    const loose = { ...chatOf(ben), parentId: null };
    const mixed = makeRoom(
      makeMessages([
        { by: BOT_ID, bot: true, member: ben },
        { by: "12" }, // left the server
        { by: "7", member: ann },
      ]),
    );
    await firstRound(makeClient([closed, elsewhere, voice, loose, mixed]));
    expect(request().agentContext.participantUserIds).toEqual(["7"]);
    expect(elsewhere.messages.fetch).not.toHaveBeenCalled();
    expect(mixed.messages.fetch).toHaveBeenCalledWith({ limit: 100 });
  });

  it.each([
    ["the server is unknown", "[RandomTagJob] Guild 2 not found"],
    ["the channel is unknown", "[RandomTagJob] Channel 20 not found"],
    ["nobody wrote lately", "[RandomTagJob] No active human authors found"],
    [
      "the last word was Lupos's own",
      "=randomTag\n[RandomTagJob] ⏭️ Last message was from Lupos, skipping",
    ],
  ])("asks for nothing when %s", async (when, line) => {
    if (when.includes("channel")) {
      mocks.getChannelById.mockReturnValue(undefined);
    }
    if (when.includes("last word")) {
      mocks.fetchMessages.mockResolvedValue(makeMessages([{ by: BOT_ID }]));
    }
    const room = when.includes("nobody") ? chatOf() : chatOf(ann);
    await firstRound(makeClient([room]), when.includes("server") ? "2" : "1");
    expect(printed.join("\n")).toContain(line);
    expect(mocks.generateAgentResponse).not.toHaveBeenCalled();
    expect(mocks.startTypingInterval).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ["nothing came back", "[RandomTagJob] No text generated, skipping"],
    ["the asking failed", "[RandomTagJob] Error: down"],
    ["the sending failed", "[RandomTagJob] Error: Missing Access"],
  ])("stops typing when %s", async (when, line) => {
    if (when.includes("nothing")) {
      mocks.generateAgentResponse.mockResolvedValue({ text: "" });
    }
    if (when.includes("asking")) {
      mocks.generateAgentResponse.mockRejectedValue(new Error("down"));
    }
    send.mockRejectedValue(new Error("Missing Access"));
    await firstRound(makeClient([chatOf(ann)]));
    expect(mocks.clearTypingInterval).toHaveBeenCalledExactlyOnceWith(TYPING);
    expect(printed.join("\n")).toContain(line);
  });
});

describe("what it asks for", () => {
  it("carries the people, what is known of them, and the chat", async () => {
    mocks.fetchMessages.mockResolvedValue(
      makeMessages([
        { by: "8", content: "second", member: ben },
        { by: "9" }, // a picture without words
        { by: "7", content: "first" },
      ]),
    );
    // How long ago is told by Temporal, which the fake clock does not move.
    const createdAt = String(Temporal.Now.instant().subtract({ hours: 48 }));
    mocks.searchMemories.mockResolvedValue({
      memories: [{ content: "owes gold", createdAt }],
    });
    await firstRound(makeClient([chatOf(ann)]));
    expect(mocks.searchMemories).toHaveBeenCalledWith({
      guildId: "1",
      userIds: ["7"],
      queryText: "Ann",
      limit: 3,
    });
    const { messages, agentContext, maxTokens, traceId } = request();
    expect(messages).toEqual([
      {
        role: "user",
        content:
          "Generate a message tagging Ann (<@7>). You're initiating a group conversation. Be chaotic and in-character. Make sure you involve all of them." +
          "\n\n## PEOPLE CONTEXT:" +
          "\n### KNOWN INFO ABOUT ANN:\nLikes fish." +
          "\n### YOUR MEMORIES ABOUT ANN:\n- owes gold (remembered 2 days ago)" +
          "\n\n## RECENT CHAT CONTEXT (STAY ON THIS TOPIC):\nuser-7: first\nBen: second\n",
      },
    ]);
    expect(maxTokens).toBe(1024);
    expect(traceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(agentContext).toMatchObject({
      platform: "discord",
      guildId: "1",
      channelId: "20",
      participantUserIds: ["7"],
      platformContext: {
        ids: "# Discord IDs\n- Guild ID: 1\n- Channel ID: 20",
      },
    });
    const { description } = agentContext.platformContext;
    expect(description).toMatch(
      /^# SPECIAL TASK: INITIATE GROUP CONVERSATION\n/,
    );
    expect(description).toContain(
      "The people you are tagging are: Ann (<@7>)\n\n## RULES:\n- You MUST tag ALL of them in your message: <@7>\n",
    );
  });

  it("says so when nothing is known and nobody spoke", async () => {
    mocks.searchMemories.mockRejectedValue(new Error("no memory"));
    await firstRound(makeClient([chatOf(ben)]));
    expect(request().messages[0].content).toMatch(
      /## PEOPLE CONTEXT:\nNo specific info available\.\n\n## No recent messages — just vibe and be chaotic\.$/,
    );
    expect(printed.join("\n")).toContain(
      "[RandomTagJob] Memory retrieval for Ben failed: no memory",
    );
  });

  it.each([
    ["GOOGLE", "fast-google"],
    ["OPENAI", "fast-openai"],
    ["LOCAL", "fast-local"],
    ["ANTHROPIC", "fast-anthropic"],
  ])("takes the fast model of %s", async (type, model) => {
    Object.assign(config, {
      LANGUAGE_MODEL_TYPE: type,
      GOOGLE_LANGUAGE_MODEL_FAST: "fast-google",
      FAST_LANGUAGE_MODEL_OPENAI: "fast-openai",
      FAST_LANGUAGE_MODEL_LOCAL: "fast-local",
      ANTHROPIC_LANGUAGE_MODEL_FAST: "fast-anthropic",
    });
    await firstRound(makeClient([chatOf(ann)]));
    expect(request()).toMatchObject({ type, model });
  });
});

it("the next round comes ten minutes to an hour later", async () => {
  await firstRound(makeClient([chatOf(ann)]));
  await vi.advanceTimersByTimeAsync(9 * MINUTE);
  expect(send).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(60 * MINUTE);
  expect(send.mock.calls.length).toBeGreaterThan(1);
});
