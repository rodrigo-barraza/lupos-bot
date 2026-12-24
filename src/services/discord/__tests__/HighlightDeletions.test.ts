// ============================================================
// HighlightDeletions.test.ts — what is deleted leaves #highlights
// ============================================================

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelType, Events, MessageReferenceType } from "discord.js";
import type { MongoClient } from "mongodb";
import {
  GUILD_ID,
  OTHER_GUILD_ID,
} from "#root/services/__tests__/support/fakeDiscord.ts";
import {
  added,
  archive,
  cards,
  channel,
  client,
  deletedThreads,
  edited,
  fetchChannel,
  field,
  gateway,
  highlights,
  knows,
  makeReacted,
  messageId,
  parent,
  people,
  posted,
  PUBLIC_ID,
  refusal,
  replyTo,
  sent,
  settle,
  STAFF_ID,
  start,
  THREAD_ID,
  threadUnder,
  useHighlightScene,
  user,
} from "./support/highlightScene.ts";

const { default: ReactionHighlights } =
  await import("../ReactionHighlights.ts");
const { default: DeletedThreadWatch } =
  await import("../DeletedThreadWatch.ts");

useHighlightScene((client) => {
  ReactionHighlights.listen(client, {} as MongoClient);
  DeletedThreadWatch.listen(client);
});

describe("what is deleted leaves #highlights", () => {
  const deletions: [name: string, delete_: (id: string) => void][] = [
    ["deleted", (id) => gateway("MESSAGE_DELETE", { id })],
    ["purged", (id) => gateway("MESSAGE_DELETE_BULK", { ids: ["1", id] })],
  ];

  it.each(deletions)("a card whose message is %s", async (_name, delete_) => {
    posted();
    posted({ messageId: "another", highlightMessageId: "901" });
    delete_(messageId);
    await settle();
    expect(highlights.delete.mock.calls).toEqual([["900"]]);
    expect(cards.documents.map((card) => card.messageId)).toEqual(["another"]);
  });

  it.each(deletions)(
    "a message %s while its card waits in line",
    async (_name, delete_) => {
      let release = (_card: { id: string }) => {};
      highlights.send.mockReturnValueOnce(
        new Promise((resolve) => (release = resolve)),
      );
      const first = makeReacted([{ by: people(5) }], { id: `${messageId}0` });
      client.emit(Events.MessageReactionAdd, { message: first }, user);
      const waiting = makeReacted([{ by: people(5), cached: "in full" }]);
      client.emit(Events.MessageReactionAdd, { message: waiting }, user);
      await vi.waitFor(() => expect(highlights.send).toHaveBeenCalled());

      delete_(messageId);
      release({ id: "901" });
      await settle();
      expect(highlights.send).toHaveBeenCalledTimes(1);
      expect(cards.documents.map((card) => card.messageId)).toEqual([first.id]);
    },
  );

  it("a message deleted while its card is being drawn", async () => {
    const message = makeReacted([{ by: people(5) }]);
    const [reaction] = message.reactions.cache.values();
    const fetchUsers = reaction.users.fetch.bind(reaction.users);
    reaction.users.fetch = vi.fn(async (options) => {
      gateway("MESSAGE_DELETE", { id: messageId });
      return fetchUsers(options);
    }) as typeof fetchUsers;
    await added(message);
    expect(reaction.users.fetch).toHaveBeenCalled();
    expect(highlights.send).not.toHaveBeenCalled();
  });

  it("a card posted in the moment its message is deleted", async () => {
    highlights.send.mockImplementationOnce(async () => {
      gateway("MESSAGE_DELETE", { id: messageId });
      return { id: "900" };
    });
    await added(makeReacted([{ by: people(5) }]));
    expect(highlights.delete).toHaveBeenCalledWith("900");
    expect(cards.documents).toEqual([]);
  });

  it("the quote of a deleted message, not the card around it", async () => {
    const source = channel(PUBLIC_ID, { holds: [parent("my secret")] });
    knows(source);
    const reply = makeReacted([{ by: people(5) }], replyTo(PUBLIC_ID));
    await added(reply);
    expect(field(sent()[0], "Replying To")).toBe("my secret");

    knows(channel(PUBLIC_ID, { holds: [reply] }));
    gateway("MESSAGE_DELETE", { id: "77" });
    await settle();
    expect(edited()[0].description).toBe("look at this");
    expect(JSON.stringify(edited())).not.toContain("secret");
    expect(highlights.delete).not.toHaveBeenCalled();
  });

  it("all a deleted thread held: its cards, and quotes from it", async () => {
    const reply = makeReacted([{ by: people(5) }], replyTo(THREAD_ID));
    knows(channel(PUBLIC_ID, { holds: [reply] }));
    posted({ quotedMessageId: "77", quotedChannelId: THREAD_ID });
    posted({
      messageId: "in the thread",
      highlightMessageId: "901",
      channelId: THREAD_ID,
    });
    gateway("THREAD_DELETE", { id: THREAD_ID, parent_id: PUBLIC_ID });
    await settle();
    expect(highlights.delete.mock.calls).toEqual([["901"]]);
    expect(highlights.edit).toHaveBeenCalledTimes(1);
    expect(cards.documents).toMatchObject([
      { messageId, quotedMessageId: null },
    ]);
  });

  it("all a deleted channel held, and the threads below it", async () => {
    const reply = makeReacted([{ by: people(5) }]);
    knows(channel(PUBLIC_ID, { holds: [reply] }));
    const elsewhere = { channelId: PUBLIC_ID, messageId: "stays" };
    posted({ ...elsewhere, highlightMessageId: "901" });
    posted({ quotedMessageId: "77", quotedChannelId: STAFF_ID });
    posted({ messageId: "in it", channelId: STAFF_ID });
    const below = { channelId: THREAD_ID, parentChannelId: STAFF_ID };
    posted({ ...below, messageId: "below it", highlightMessageId: "902" });

    gateway("CHANNEL_DELETE", { id: STAFF_ID, type: ChannelType.GuildText });
    await settle();
    expect(highlights.delete.mock.calls).toEqual([["900"], ["902"]]);
    expect(highlights.edit).toHaveBeenCalledTimes(1);
    expect(cards.documents).toMatchObject([
      elsewhere,
      { messageId, quotedMessageId: null, quotedChannelId: null },
    ]);
  });

  it("a quote from a thread below a deleted channel", async () => {
    const reply = makeReacted([{ by: people(5) }], replyTo(THREAD_ID));
    const below = threadUnder(channel(STAFF_ID), [parent("my secret")]);
    knows(below, channel(PUBLIC_ID, { holds: [reply] }));
    await added(reply);
    expect(field(sent()[0], "Replying To")).toBe("my secret");

    knows(threadUnder(channel(STAFF_ID)));
    gateway("CHANNEL_DELETE", { id: STAFF_ID, type: ChannelType.GuildText });
    await settle();
    expect(JSON.stringify(edited())).not.toContain("secret");
  });

  it("nothing when only the category around a channel is deleted", async () => {
    const source = channel(PUBLIC_ID, { parentId: "the category" });
    await added(makeReacted([{ by: people(5) }], { channel: source }));
    gateway("CHANNEL_DELETE", { id: "the category" });
    await settle();
    expect(highlights.delete).not.toHaveBeenCalled();
    expect(cards.documents).toMatchObject([{ messageId }]);
  });

  it("not the message a deleted thread began with, which has its id", async () => {
    gateway("THREAD_DELETE", { id: messageId, parent_id: PUBLIC_ID });
    await added(makeReacted([{ by: people(5) }]));
    expect(highlights.send).toHaveBeenCalledTimes(1);

    gateway("THREAD_DELETE", { id: messageId, parent_id: PUBLIC_ID });
    await settle();
    expect(highlights.delete).not.toHaveBeenCalled();
  });

  it("a card a moderator took out before", async () => {
    posted();
    highlights.delete.mockRejectedValue(refusal("UnknownMessage"));
    gateway("MESSAGE_DELETE", { id: messageId });
    await settle();
    expect(cards.documents).toEqual([]);
  });

  it("nothing for a deletion in another server", async () => {
    posted();
    gateway("MESSAGE_DELETE", { id: messageId, guild_id: OTHER_GUILD_ID });
    await settle();
    expect(highlights.delete).not.toHaveBeenCalled();
  });
});

describe("a card whose quote was deleted", () => {
  beforeEach(() => posted({ quotedMessageId: "77", quotedChannelId: "78" }));

  it.each([
    "UnknownMessage",
    "UnknownChannel",
    "MissingAccess",
    "MissingPermissions",
  ] as const)(
    "goes when Discord answers %s about its own message",
    async (reason) => {
      fetchChannel.mockRejectedValue(refusal(reason));
      gateway("MESSAGE_DELETE", { id: "77" });
      await settle();
      expect(highlights.delete.mock.calls).toEqual([["900"]]);
      expect(cards.documents).toEqual([]);
    },
  );

  it("goes when its channel is not public any more", async () => {
    const source = channel(PUBLIC_ID, { isPublic: false });
    const place = { channel: source };
    const message = makeReacted([{ by: people(5) }], place);
    knows(channel(PUBLIC_ID, { holds: [message] }));
    gateway("MESSAGE_DELETE", { id: "77" });
    await settle();
    expect(highlights.delete.mock.calls).toEqual([["900"]]);
  });

  /** What Discord did not answer in time is asked again, here and later. */
  const failsOnce = () =>
    fetchChannel.mockRejectedValueOnce(new Error("socket hang up"));

  function reads() {
    knows(channel(PUBLIC_ID, { holds: [makeReacted([{ by: people(5) }])] }));
  }

  it("waits for Discord to answer, and is drawn again then", async () => {
    vi.useFakeTimers();
    try {
      reads();
      failsOnce();
      gateway("MESSAGE_DELETE", { id: "77" });
      await settle();
      expect(highlights.delete).not.toHaveBeenCalled();
      expect(highlights.edit).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledTimes(1);
      vi.mocked(console.error).mockClear();

      await vi.advanceTimersByTimeAsync(60_000);
      expect(highlights.edit).toHaveBeenCalledTimes(1);
      expect(cards.documents).toMatchObject([{ quotedMessageId: null }]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not keep the others waiting", async () => {
    vi.useFakeTimers();
    try {
      reads();
      failsOnce();
      cards.documents.unshift({ ...cards.documents[0], messageId: "first" });
      gateway("MESSAGE_DELETE", { id: "77" });
      await settle();
      expect(highlights.edit).toHaveBeenCalledTimes(1);
      expect(cards.documents).toMatchObject([
        { messageId: "first", outdated: true },
        { messageId, quotedMessageId: null },
      ]);
      vi.mocked(console.error).mockClear();
    } finally {
      vi.useRealTimers();
    }
  });

  it("is drawn again after a restart that came first", async () => {
    reads();
    cards.documents[0].outdated = true;
    start();
    await settle();
    expect(highlights.edit).toHaveBeenCalledTimes(1);
    expect(cards.documents[0]).not.toHaveProperty("outdated");
  });

  it("is settled, too, when a moderator had taken it out", async () => {
    reads();
    highlights.edit.mockRejectedValue(refusal("UnknownMessage"));
    gateway("MESSAGE_DELETE", { id: "77" });
    await settle();
    expect(highlights.send).not.toHaveBeenCalled();
    expect(cards.documents).toMatchObject([{ quotedMessageId: null }]);
    expect(cards.documents[0]).not.toHaveProperty("outdated");
  });
});

describe("what was deleted while the bot was away", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout"] }));
  afterEach(() => vi.useRealTimers());

  /** A new session, in which Discord knows only the public channel. */
  async function comesBack() {
    const general = channel(PUBLIC_ID, {
      holds: [makeReacted([{ by: people(5) }])],
    });
    knows(general);
    const guild = {
      id: GUILD_ID,
      available: true,
      channels: {
        cache: new Map([[PUBLIC_ID, general]]),
        fetchActiveThreads: async () => ({ threads: new Map() }),
      },
    };
    const get = vi.fn().mockRejectedValue(refusal("UnknownChannel"));
    const guilds = { cache: new Map([[GUILD_ID, guild]]) };
    Object.assign(client, { guilds, rest: { get } });
    client.emit(Events.ShardReady, 0);
    await vi.advanceTimersByTimeAsync(10_000);
  }

  /** One card about a message in it, and one that quotes another. */
  function cardsFrom(channelId: string, type: ChannelType) {
    posted({ quotedMessageId: "77", quotedChannelId: channelId });
    posted({ messageId: "in it", highlightMessageId: "901", channelId });
    archive.documents.push({
      guildId: GUILD_ID,
      channelId,
      channel: { type, parentId: PUBLIC_ID },
    });
  }

  it.each([
    ["thread", THREAD_ID, ChannelType.PublicThread, [{ _id: THREAD_ID }]],
    ["channel", STAFF_ID, ChannelType.GuildText, []],
  ])("leaves #highlights, too: a %s", async (_name, id, type, recorded) => {
    cardsFrom(id, type);
    await comesBack();
    await settle();
    expect(highlights.delete.mock.calls).toEqual([["901"]]);
    expect(highlights.edit).toHaveBeenCalledTimes(1);
    expect(cards.documents).toMatchObject([
      { messageId, quotedMessageId: null },
    ]);
    expect(deletedThreads.documents).toMatchObject(recorded);
    expect(deletedThreads.documents).toHaveLength(recorded.length);
  });

  it("is not settled before the cards are marked", async () => {
    cardsFrom(THREAD_ID, ChannelType.PublicThread);
    const noPrimary = new Error("no primary");
    vi.spyOn(cards, "updateMany").mockRejectedValueOnce(noPrimary);
    await comesBack();
    expect(deletedThreads.documents).toEqual([]);
    expect(console.error).toHaveBeenCalledTimes(1);
    vi.mocked(console.error).mockClear();

    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(deletedThreads.documents).toHaveLength(1);
    expect(highlights.delete.mock.calls).toEqual([["901"]]);
  });
});

describe("a card from before quotes were remembered", () => {
  const CATEGORY_ID = "the category";
  const { reference } = replyTo(PUBLIC_ID);

  /** Such a card, and its message in the archive. */
  function oldCard(message: object, channelId = PUBLIC_ID) {
    const card = { messageId, highlightMessageId: "900", channelId };
    cards.documents.push({ ...card });
    const inChannel = { type: ChannelType.GuildText, parentId: CATEGORY_ID };
    archive.documents.push({ id: messageId, channel: inChannel, ...message });
    return card;
  }

  it("loses its quote when that is deleted", async () => {
    oldCard({ reference });
    start();
    await settle();
    knows(channel(PUBLIC_ID, { holds: [makeReacted([{ by: people(5) }])] }));
    gateway("MESSAGE_DELETE", { id: "77" });
    await settle();
    expect(highlights.edit).toHaveBeenCalledTimes(1);
    expect(field(edited()[0], "Replying To")).toBeUndefined();
  });

  it("goes with the channel above its thread", async () => {
    const thread = { type: ChannelType.PublicThread, parentId: PUBLIC_ID };
    const { reference } = replyTo(THREAD_ID);
    const card = oldCard({ channel: thread, reference }, THREAD_ID);
    start();
    await settle();
    expect(cards.documents).toEqual([
      {
        ...card,
        parentChannelId: PUBLIC_ID,
        quotedMessageId: "77",
        quotedChannelId: THREAD_ID,
        quotedParentChannelId: PUBLIC_ID,
      },
    ]);
    gateway("CHANNEL_DELETE", { id: PUBLIC_ID });
    await settle();
    expect(cards.documents).toEqual([]);
  });

  it.each([
    ["quotes nothing", { reference: null }],
    [
      "holds a forward, which is a copy",
      { reference: { ...reference, type: MessageReferenceType.Forward } },
    ],
  ])("is looked up once when it %s", async (_name, message) => {
    const card = oldCard(message);
    const read = vi.spyOn(archive, "findOne").mockClear();
    start();
    await settle();
    start();
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
    expect(cards.documents).toEqual([
      {
        ...card,
        parentChannelId: null,
        quotedMessageId: null,
        quotedChannelId: null,
        quotedParentChannelId: null,
      },
    ]);
  });

  it("stays unknown when the archive has no such message", async () => {
    const card = oldCard({ id: "another" });
    start();
    await settle();
    expect(cards.documents).toEqual([card]);
  });

  it("is left as it is when what it shows was gone before", async () => {
    oldCard({ reference, isDeleted: true });
    start();
    await settle();
    expect(highlights.edit).not.toHaveBeenCalled();
    expect(highlights.delete).not.toHaveBeenCalled();
  });
});
