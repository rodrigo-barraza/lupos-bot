// The messages an answer is written from: what stands in when Discord
// will not give them, and what changes while the turn waits its go.

vi.mock("#root/services/DiscordUtilityService.ts", () => ({
  default: { fetchMessages: vi.fn() },
}));

import { Collection } from "discord.js";

import type { QueuedMessageData } from "../DiscordState.ts";
const { catchUp, historyFor } = await import("../ReplyHistory.ts");
const DiscordState = (await import("../DiscordState.ts")).default;
const { default: DiscordUtilityService } =
  await import("#root/services/DiscordUtilityService.ts");

const BOT_ID = "900000000000000001";
const MEMBER_ID = "800000000000000001";
const id = (n: number) => String(700000000000000000n + BigInt(n));

const said = (n: number, authorId = MEMBER_ID) => ({
  id: id(n),
  author: { id: authorId },
});

/** Message `n`, in a channel of which discord.js holds `held`. */
function trigger(n: number, held: object[] = []) {
  const message = {
    ...said(n),
    client: { user: { id: BOT_ID } },
    channel: { id: "channel-1", messages: { cache: new Map() } },
  };
  for (const other of [...held, message] as { id: string }[]) {
    message.channel.messages.cache.set(other.id, other);
  }
  return message as never as QueuedMessageData["message"];
}

const collected = (messages: object[]) =>
  new Collection(
    (messages as { id: string }[]).map((message) => [message.id, message]),
  ) as never as QueuedMessageData["recentMessages"];

beforeEach(() => {
  vi.mocked(DiscordUtilityService.fetchMessages).mockReset();
  DiscordState.cancelledMessageIds.clear();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("historyFor", () => {
  it("is the fetched messages, oldest first, then the message itself", async () => {
    vi.mocked(DiscordUtilityService.fetchMessages).mockResolvedValue(
      collected([said(2), said(1)]),
    );
    const history = await historyFor({} as never, trigger(3));
    expect([...history.keys()]).toEqual([id(1), id(2), id(3)]);
  });

  it.each([
    ["what do you all think", undefined, 100],
    ["draw the top 5 people here", undefined, 500],
    ["add bob to this", { messageId: id(1) }, 500],
    ["add bob to the raid", undefined, 100],
  ])(
    "for '%s' (replying to %o) reads %d messages back",
    async (content, reference, limit) => {
      vi.mocked(DiscordUtilityService.fetchMessages).mockResolvedValue(
        collected([]),
      );
      const message = Object.assign(trigger(3), { content, reference });
      await historyFor({} as never, message as never);
      expect(
        DiscordUtilityService.fetchMessages,
      ).toHaveBeenCalledExactlyOnceWith(expect.anything(), "channel-1", {
        limit,
        before: id(3),
      });
    },
  );

  it.each([
    ["fails", () => Promise.reject(new Error("503"))],
    ["finds no channel", () => Promise.resolve(null)],
  ])(
    "falls back to the messages in memory when the fetch %s",
    async (_, fetch) => {
      vi.mocked(DiscordUtilityService.fetchMessages).mockImplementation(fetch);
      const message = trigger(3, [said(2), said(1), said(4)]);
      const history = await historyFor({} as never, message);
      expect([...history.keys()]).toEqual([id(1), id(2), id(3)]);
    },
  );
});

describe("catchUp", () => {
  it("drops a message deleted while the turn waited", () => {
    const message = trigger(3);
    const recentMessages = collected([said(1), said(2), message]);
    DiscordState.markCancelled(id(2));
    catchUp({ message, recentMessages, actionType: "CREATE" });
    expect([...recentMessages.keys()]).toEqual([id(1), id(3)]);
  });

  it("adds what he posted meanwhile, and only that, before the message being answered", () => {
    const message = trigger(3, [said(1), said(4, BOT_ID), said(5)]);
    const recentMessages = collected([said(1), message]);
    catchUp({ message, recentMessages, actionType: "CREATE" });
    expect([...recentMessages.keys()]).toEqual([id(1), id(4), id(3)]);
  });
});
