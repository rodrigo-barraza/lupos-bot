// Reading a channel's messages page by page, and the listeners every module
// registers its handlers through.

import { Collection } from "discord.js";
import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";

type Page = { limit: number; before?: string; after?: string; around?: string };

/** A channel of messages 1…`count`, newest first as Discord returns them. */
function channelOf(count: number) {
  const ids = Array.from({ length: count }, (_, index) => index + 1);
  const pages: Page[] = [];
  const fetch = vi.fn(async (page: Page) => {
    pages.push(page);
    let picked = ids;
    if (page.before) picked = ids.filter((id) => id < Number(page.before));
    if (page.after) {
      picked = ids.filter((id) => id > Number(page.after)).slice(0, page.limit);
    }
    return new Collection(
      picked
        .slice(-page.limit)
        .reverse()
        .map((id) => [String(id), { id: String(id) }]),
    );
  });
  const client = {
    channels: {
      cache: new Collection([["5", { id: "5", messages: { fetch } }]]),
    },
  };
  return { client: client as never, pages };
}

const read = async (
  client: never,
  options?: Parameters<typeof DiscordUtilityService.fetchMessages>[2],
) => {
  const messages = await DiscordUtilityService.fetchMessages(
    client,
    "5",
    options,
  );
  return [...messages!.keys()].map(Number);
};

describe("fetchMessages", () => {
  it("knows no channel it has not seen", async () => {
    const { client } = channelOf(1);
    expect(await DiscordUtilityService.fetchMessages(client, "6")).toBeNull();
  });

  it("reads the last ten unless told otherwise", async () => {
    const { client, pages } = channelOf(20);
    expect(await read(client)).toEqual([
      20, 19, 18, 17, 16, 15, 14, 13, 12, 11,
    ]);
    expect(pages).toEqual([{ limit: 10, cache: true }]);
  });

  it("goes back page by page until it has enough", async () => {
    const { client, pages } = channelOf(300);
    const ids = await read(client, { limit: 150, cache: false });
    expect(ids).toHaveLength(150);
    expect([ids[0], ids.at(-1)]).toEqual([300, 151]);
    expect(pages).toEqual([
      { limit: 100, cache: false },
      { limit: 50, before: "201", cache: false },
    ]);
  });

  it("goes forward from a message", async () => {
    const { client, pages } = channelOf(300);
    const ids = await read(client, { limit: 150, after: "10" });
    expect(new Set(ids).size).toBe(150);
    expect([Math.min(...ids), Math.max(...ids)]).toEqual([11, 160]);
    expect(pages.map(({ after }) => after)).toEqual(["10", "110"]);
  });

  it("stops at the start of the channel", async () => {
    const { client, pages } = channelOf(120);
    expect(await read(client, { limit: 500, before: "121" })).toHaveLength(120);
    expect(pages.map(({ before }) => before)).toEqual(["121", "21", "1"]);
  });

  it("asks once for what surrounds a message", async () => {
    const { client, pages } = channelOf(30);
    await read(client, { limit: 500, around: "9" });
    expect(pages).toEqual([{ limit: 100, around: "9", cache: true }]);
  });
});

describe("a listener", () => {
  const mongo = { name: "mongo" } as never;
  const both = { mongo, localMongo: mongo };

  /** Registers with `register`, then lets Discord send `values`. */
  const heard = (
    register: (client: never, handler: () => void) => unknown,
    handler: () => void,
    ...values: unknown[]
  ) => {
    const listeners: [string, (...values: unknown[]) => void][] = [];
    const client = {
      on: (event: string, listener: () => void) =>
        listeners.push([event, listener]),
    };
    register(client as never, handler);
    const [event, listener] = listeners.at(-1)!;
    listener(...values);
    return { event, client };
  };

  const {
    onEventAutoModerationActionExecution,
    onEventChannelCreate,
    onEventClientReady,
    onEventGuildMemberAdd,
    onEventGuildMemberAvailable,
    onEventGuildMemberRemove,
    onEventGuildMemberUpdate,
    onEventInteractionCreate,
    onEventMessageCreate,
    onEventMessageUpdate,
    onEventPresenceUpdate,
    onEventVoiceStateUpdate,
  } = DiscordUtilityService;
  type Register = (client: never, handler: () => void) => unknown;

  it.each<[string, Register, unknown[], unknown[]]>([
    ["clientReady", (c, h) => onEventClientReady(c, both, h), [], [both]],
    [
      "messageCreate",
      (c, h) => onEventMessageCreate(c, both, h),
      ["m"],
      [both, "m"],
    ],
    [
      "messageUpdate",
      (c, h) => onEventMessageUpdate(c, both, h),
      ["o", "n"],
      [both, "o", "n"],
    ],
    [
      "guildMemberAdd",
      (c, h) => onEventGuildMemberAdd(c, mongo, h),
      ["m"],
      [mongo, "m"],
    ],
    [
      "guildMemberAvailable",
      (c, h) => onEventGuildMemberAvailable(c, mongo, h),
      ["m"],
      [mongo, "m"],
    ],
    [
      "interactionCreate",
      (c, h) => onEventInteractionCreate(c, mongo, h),
      ["i"],
      [mongo, "i"],
    ],
    [
      "presenceUpdate",
      (c, h) => onEventPresenceUpdate(c, h),
      ["o", "n"],
      ["o", "n"],
    ],
    [
      "voiceStateUpdate",
      (c, h) => onEventVoiceStateUpdate(c, mongo, h),
      ["o", "n"],
      [mongo, "o", "n"],
    ],
    ["channelCreate", (c, h) => onEventChannelCreate(c, h), ["c"], ["c"]],
    [
      "autoModerationActionExecution",
      (c, h) => onEventAutoModerationActionExecution(c, h),
      ["e"],
      ["e"],
    ],
    [
      "guildMemberRemove",
      (c, h) => onEventGuildMemberRemove(c, mongo, h),
      ["m"],
      [mongo, "m"],
    ],
    [
      "guildMemberUpdate",
      (c, h) => onEventGuildMemberUpdate(c, mongo, h),
      ["o", "n"],
      [mongo, "o", "n"],
    ],
  ])("of %s hands on what it hears", (event, register, sent, received) => {
    const handler = vi.fn();
    const outcome = heard(register, handler, ...sent);
    expect(outcome.event).toBe(event);
    expect(handler).toHaveBeenCalledExactlyOnceWith(
      outcome.client,
      ...received,
    );
  });

  it("logs what its handler throws and goes on", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const failure = new Error("broken");
    heard(
      (client, handler) => onEventChannelCreate(client, handler),
      () => {
        throw failure;
      },
      "c",
    );
    await vi.waitFor(() =>
      expect(logged).toHaveBeenCalledExactlyOnceWith(
        "❌ [DiscordUtilityService:channelCreate] Unhandled error in event handler:",
        failure,
      ),
    );
    logged.mockRestore();
  });
});
