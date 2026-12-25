// ============================================================
// HighlightCleanup.test.ts — old cards that show what they may not
// ============================================================

import { describe, expect, it, vi } from "vitest";
import { ChannelType, Client, MessageReferenceType, Routes } from "discord.js";
import {
  BOT_ID,
  GUILD_ID,
  ReadMessageHistory,
  ViewChannel,
} from "#root/services/__tests__/support/fakeDiscord.ts";
import {
  EXCLUDED_ID,
  PUBLIC_ID,
  STAFF_ID,
  THREAD_ID,
  cards,
  channel,
  client,
  edited,
  fetchChannel,
  highlights,
  knows,
  makeReacted,
  parent,
  people,
  posted,
  quoteIn,
  reactionsOf,
  refusal,
  replyTo,
  threadUnder,
  useHighlightScene,
} from "./support/highlightScene.ts";

const { cleanHighlights, loadWithoutGateway } =
  await import("../HighlightCleanup.ts");

useHighlightScene();

const ADULT_ID = "31";
const clean = (apply: boolean) =>
  cleanHighlights(client as unknown as Client, {
    apply,
    refresh: async () => {},
  });

const none = { deleted: 0, private: 0, ageRestricted: 0, notice: 0 };
const fine = { cards: 1, removed: none, redrawn: none, failed: 0 };
const toRemove = (why: string) => ({ ...fine, removed: { ...none, [why]: 1 } });
const toRedraw = (why: string) => ({ ...fine, redrawn: { ...none, [why]: 1 } });

/** A message with a card, which answers one in the named channel. */
const answer = (answers = PUBLIC_ID) => {
  const message = makeReacted([{ by: people(5) }], replyTo(answers));
  return Object.assign(message, { id: "here" });
};
const quoting = (quotedChannelId: string) => ({
  messageId: "here",
  quotedMessageId: "77",
  quotedChannelId,
});

describe("cleaning up #highlights", () => {
  const holds = [parent("secret"), parent("secret", { id: "here" })];
  const notice = { id: "here", system: true };
  const adult = () => channel(ADULT_ID, { nsfw: true, holds });

  it.each([
    ["deleted", "gone itself", PUBLIC_ID, []],
    ["deleted", "in a deleted thread", THREAD_ID, []],
    ["private", "in a staff channel", STAFF_ID, []],
    ["ageRestricted", "in an age-restricted channel", ADULT_ID, []],
    ["ageRestricted", "in the one that is not marked", EXCLUDED_ID, []],
    ["notice", "a notice", PUBLIC_ID, [parent("secret", notice)]],
  ])("removes a card whose message is %s: %s", async (why, _name, id, held) => {
    knows(
      channel(PUBLIC_ID, { holds: held }),
      channel(STAFF_ID, { isPublic: false, holds }),
      channel(EXCLUDED_ID, { holds }),
      adult(),
    );
    posted({ messageId: "here", channelId: id });
    expect(await clean(false)).toEqual(toRemove(why));
    expect(highlights.delete).not.toHaveBeenCalled();
    expect(cards.documents).toHaveLength(1);

    expect(await clean(true)).toEqual(toRemove(why));
    expect(highlights.delete.mock.calls).toEqual([["900"]]);
    expect(await clean(true)).toEqual({ ...fine, cards: 0 });
  });

  it.each([
    ["deleted", "gone itself", PUBLIC_ID],
    ["private", "in a staff channel", STAFF_ID],
    ["ageRestricted", "in an age-restricted channel", ADULT_ID],
    ["ageRestricted", "in a thread under one", THREAD_ID],
  ])("draws a card without a quote that is %s: %s", async (why, _name, id) => {
    knows(
      channel(PUBLIC_ID, { holds: [answer(id)] }),
      channel(STAFF_ID, { isPublic: false, holds }),
      threadUnder(adult(), holds),
      adult(),
    );
    posted(quoting(id));
    expect(await clean(false)).toEqual(toRedraw(why));
    expect(highlights.edit).not.toHaveBeenCalled();

    expect(await clean(true)).toEqual(toRedraw(why));
    expect(highlights.delete).not.toHaveBeenCalled();
    expect(highlights.edit).toHaveBeenCalledTimes(1);
    expect(quoteIn(edited()[0])).toBeUndefined();
    expect(await clean(true)).toEqual(fine);
  });

  it("removes, and says so, a card that has both faults", async () => {
    const message = Object.assign(answer(), { channel: adult() });
    knows(channel(ADULT_ID, { nsfw: true, holds: [message] }));
    posted({ ...quoting(PUBLIC_ID), channelId: ADULT_ID });
    expect(await clean(true)).toEqual(toRemove("ageRestricted"));
    expect(highlights.delete.mock.calls).toEqual([["900"]]);
  });

  it("leaves a card alone when all it shows is there for everyone", async () => {
    knows(channel(PUBLIC_ID, { holds: [answer(), parent("hello")] }));
    posted(quoting(PUBLIC_ID));
    expect(await clean(true)).toEqual(fine);
    expect(highlights.edit).not.toHaveBeenCalled();
  });

  it("takes no answer for no deletion, and goes on", async () => {
    fetchChannel.mockRejectedValueOnce(new Error("socket hang up"));
    knows(channel(PUBLIC_ID));
    posted({ messageId: "unanswered" });
    posted({ messageId: "gone", highlightMessageId: "901" });
    expect(await clean(true)).toEqual({
      ...toRemove("deleted"),
      cards: 2,
      failed: 1,
    });
    expect(highlights.delete.mock.calls).toEqual([["901"]]);
    expect(cards.documents).toMatchObject([{ messageId: "unanswered" }]);
  });

  it("prints nothing about a card", async () => {
    knows(channel(PUBLIC_ID, { holds: [answer()] }));
    posted(quoting("78"));
    await clean(true);
    expect(highlights.edit).toHaveBeenCalledTimes(1);
    for (const level of ["log", "warn", "error"] as const) {
      expect(vi.mocked(console[level])).not.toHaveBeenCalled();
    }
  });
});

describe("a card the archive has no message for", () => {
  const unknown = { messageId: "here", channelId: PUBLIC_ID };

  it("loses a deleted quote that only Discord still tells of", async () => {
    knows(channel(PUBLIC_ID, { holds: [answer()] }));
    cards.documents.push({ ...unknown });
    expect(await clean(false)).toEqual(toRedraw("deleted"));
    expect(cards.documents).toEqual([unknown]);

    expect(await clean(true)).toEqual(toRedraw("deleted"));
    expect(highlights.edit).toHaveBeenCalledTimes(1);
    expect(cards.documents).toMatchObject([{ quotedMessageId: null }]);
  });

  it("remembers from then on what it quotes", async () => {
    knows(channel(PUBLIC_ID, { holds: [answer(), parent("hello")] }));
    cards.documents.push({ ...unknown });
    expect(await clean(true)).toEqual(fine);
    expect(cards.documents).toEqual([
      {
        ...unknown,
        parentChannelId: null,
        quotedMessageId: "77",
        quotedChannelId: PUBLIC_ID,
        quotedParentChannelId: null,
      },
    ]);
  });
});

it("reads a message that Lupos himself reacted to", async () => {
  const roles = [
    {
      id: GUILD_ID,
      name: "@everyone",
      permissions: String(ViewChannel | ReadMessageHistory),
    },
  ];
  const place = { id: PUBLIC_ID, guild_id: GUILD_ID, name: "general" };
  const general = { ...place, type: ChannelType.GuildText };
  const count_details = { normal: 6, burst: 0 };
  const fire = { emoji: { id: null, name: "🔥" }, count: 6, count_details };
  const custom = { ...fire, emoji: { id: "55", name: "pepe" }, count: 2 };
  const lupos = { id: BOT_ID, username: "lupos", bot: true };
  const answers: Record<string, unknown> = {
    [Routes.user()]: lupos,
    [Routes.currentApplication()]: { id: BOT_ID, name: "lupos" },
    [Routes.user(BOT_ID)]: lupos,
    [Routes.guild(GUILD_ID)]: { id: GUILD_ID, name: "Test Guild", roles },
    [Routes.guildChannels(GUILD_ID)]: [general],
    [Routes.guildRoles(GUILD_ID)]: roles,
    [Routes.channelMessage(PUBLIC_ID, "4")]: {
      id: "4",
      channel_id: PUBLIC_ID,
      type: 19,
      author: { id: "7", username: "ana" },
      content: "look at this",
      timestamp: "2026-05-01T00:00:00Z",
      attachments: [],
      embeds: [],
      mentions: [],
      mention_roles: [],
      message_reference: {
        type: MessageReferenceType.Default,
        message_id: "77",
        channel_id: PUBLIC_ID,
      },
      reactions: [
        { ...fire, burst_colors: [], me: true, me_burst: false },
        { ...custom, burst_colors: [], me: false, me_burst: false },
      ],
    },
    [Routes.channelMessageReaction(PUBLIC_ID, "4", encodeURIComponent("🔥"))]: [
      ...people(5).map(String),
      BOT_ID,
    ].map((id) => ({ id, username: id })),
    [Routes.channelMessageReaction(PUBLIC_ID, "4", "pepe%3A55")]: people(2).map(
      (id) => ({ id: String(id), username: String(id) }),
    ),
  };
  const real = new Client({ intents: [] });
  vi.spyOn(real.rest, "get").mockImplementation(async (route) => {
    if (!(route in answers)) throw refusal("UnknownMessage");
    return answers[route];
  });
  const refresh = await loadWithoutGateway(real, GUILD_ID);
  posted({ ...quoting(PUBLIC_ID), messageId: "4" });

  expect(await cleanHighlights(real, { apply: true, refresh })).toEqual(
    toRedraw("deleted"),
  );
  expect(reactionsOf(edited()[0])).toBe("🔥 5  <:pepe:55> 2\n5 people reacted");

  // Closed while the script runs, which no event tells it.
  const deny = String(ViewChannel);
  const overwrite = { id: GUILD_ID, type: 0, allow: "0", deny };
  answers[Routes.guildChannels(GUILD_ID)] = [
    { ...general, permission_overwrites: [overwrite] },
  ];
  expect(await cleanHighlights(real, { apply: true, refresh })).toEqual(
    toRemove("private"),
  );
});
