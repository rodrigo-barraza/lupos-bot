// ============================================================
// ReactionHighlights.test.ts — from reactions to #highlights
// ============================================================

import { describe, expect, it, vi } from "vitest";
import {
  AttachmentFlags,
  Collection,
  Events,
  MessageReferenceType,
  StickerFormatType,
  embedLength,
} from "discord.js";
import type { MongoClient } from "mongodb";
import { BOT_ID } from "#root/services/__tests__/support/fakeDiscord.ts";
import {
  EXCLUDED_ID,
  HIGHLIGHTS_ID,
  LUPOS,
  PUBLIC_ID,
  STAFF_ID,
  added,
  cards,
  channel,
  client,
  edited,
  emptyMedia,
  field,
  grantHighlightBonus,
  highlights,
  knows,
  makeReacted,
  media,
  messageId,
  parent,
  people,
  posted,
  quoteIn,
  reactionsOf,
  refusal,
  replyTo,
  sent,
  settle,
  syncReactionsToMongo,
  takenBack,
  threadUnder,
  useHighlightScene,
} from "./support/highlightScene.ts";

const { default: ReactionHighlights } =
  await import("../ReactionHighlights.ts");

useHighlightScene((client) =>
  ReactionHighlights.listen(client, {} as MongoClient),
);

describe("who counts", () => {
  it("counts each person once, whatever they reacted with", async () => {
    const emoji = { name: "❤️", id: null };
    await added(makeReacted([{ by: people(4) }, { emoji, by: people(4) }]));
    expect(highlights.send).not.toHaveBeenCalled();

    await added(makeReacted([{ by: people(4) }, { emoji, by: [4, 5] }]));
    expect(reactionsOf(sent()[0])).toBe("🔥 4  ❤️ 2\n5 people reacted");
  });

  it("asks for every page and for super reactions", async () => {
    await added(makeReacted([{ by: people(150), burstBy: people(3, 200) }]));
    expect(reactionsOf(sent()[0])).toBe("🔥 153\n153 people reacted");
  });

  it.each([undefined, "in full", "by id"] as const)(
    "a bot's reaction is not a person's (in the cache: %s)",
    async (cached) => {
      await added(makeReacted([{ by: [...people(4), LUPOS], cached }]));
      expect(highlights.send).not.toHaveBeenCalled();

      const eyes = { emoji: { name: "👀", id: null }, by: [LUPOS], cached };
      await added(makeReacted([{ by: [...people(5), LUPOS], cached }, eyes]));
      expect(reactionsOf(sent()[0])).toBe("🔥 5\n5 people reacted");
    },
  );

  it("shows a custom emoji as itself, and names the channel", async () => {
    const emoji = { name: "pog", id: "555", animated: true };
    await added(makeReacted([{ emoji, by: people(5) }]));
    const [card] = sent();
    expect(reactionsOf(card)).toMatch(/^<a:pog:555> 5\n/);
    expect(card.footer?.text).toBe("#general");
  });
});

describe("what may be shown", () => {
  it.each([
    ["a channel not everyone can read", channel(STAFF_ID, { isPublic: false })],
    ["an age-restricted channel", channel("31", { nsfw: true })],
    ["a thread under one", threadUnder(channel("31", { nsfw: true }))],
    ["a thread under the excluded one", threadUnder(channel(EXCLUDED_ID))],
    ["#highlights itself", channel(HIGHLIGHTS_ID)],
  ])("nothing from %s", async (_name, source) => {
    const place = { channel: source, channelId: source.id };
    await added(makeReacted([{ by: people(9) }], place));
    expect(highlights.send).not.toHaveBeenCalled();
  });

  it("no notice that Discord wrote", async () => {
    await added(makeReacted([{ by: people(9) }], { system: true }));
    expect(highlights.send).not.toHaveBeenCalled();
  });

  it("what a bot wrote, Lupos too", async () => {
    const author = { id: BOT_ID, avatar: null, bot: true };
    await added(makeReacted([{ by: people(5) }], { author }));
    expect(highlights.send).toHaveBeenCalledTimes(1);
  });

  it("a reaction in a DM is ignored", async () => {
    const direct = makeReacted([{ by: people(9) }], { guild: null });
    await added(direct);
    await takenBack(direct);
    expect(highlights.send).not.toHaveBeenCalled();
  });

  it("shows a forwarded message's text", async () => {
    const snapshot = { content: "forwarded words", ...emptyMedia() };
    await added(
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
    expect(sent()[0].description).toBe("-# Forwarded\nforwarded words");
  });
});

describe("the message it answers", () => {
  async function quoteOf(content: string) {
    knows(channel(PUBLIC_ID, { holds: [parent(content)] }));
    await added(makeReacted([{ by: people(5) }], replyTo(PUBLIC_ID)));
    return quoteIn(sent()[0]);
  }

  it("is quoted in one line, cut short", async () => {
    const quote = await quoteOf("x".repeat(3000));
    expect(quote).toHaveLength(300);
    expect(quote?.endsWith("…")).toBe(true);
  });

  it("stays above the message, whatever lines it has", async () => {
    knows(channel(PUBLIC_ID, { holds: [parent("# one\n\ntwo")] }));
    await added(makeReacted([{ by: people(5) }], replyTo(PUBLIC_ID)));
    expect(sent()[0].description).toBe(
      "-# Replying to Ana: # one two\nlook at this",
    );
  });

  it("keeps a long spoiler hidden where it is cut", async () => {
    const quote = await quoteOf(`so ||${"secret ".repeat(300)}|| yes`);
    expect(quote!.length).toBeLessThanOrEqual(300);
    expect(quote!.replace(/\|\|[^|]*\|\|/g, "")).not.toContain("secret");
  });

  it("is cut between emojis, not through one", async () => {
    const quote = await quoteOf(`.${"😀".repeat(900)}`);
    expect(quote?.isWellFormed()).toBe(true);
  });

  it("is left out when a long message leaves no room for it", async () => {
    knows(channel(PUBLIC_ID, { holds: [parent("words ".repeat(99))] }));
    const content = "x".repeat(4060);
    const long = { ...replyTo(PUBLIC_ID), content };
    await added(makeReacted([{ by: people(5) }], long));
    expect(sent()[0].description).toBe(content);
  });

  it("never makes a card longer than Discord takes", async () => {
    knows(channel(PUBLIC_ID, { holds: [parent("words ".repeat(99))] }));
    const emoji = (id: number) => ({ name: "e".repeat(32), id: String(id) });
    const reactions = people(40).map((id) => ({ emoji: emoji(id), by: [id] }));
    const url = `https://discord.com/${"9".repeat(250)}`;
    const files = ["a.mp4", "b.ogg", "c.pdf"].map((name): [string] => [name]);
    const attachments = media(...files);
    const content = "x".repeat(4000);
    const full = { ...replyTo(PUBLIC_ID), url, attachments, content };
    await added(makeReacted(reactions, full));
    const [card] = sent();
    expect(embedLength(card)).toBeLessThanOrEqual(6000);
    expect(card.description!.length).toBeLessThanOrEqual(4096);
  });

  it.each([
    ["is deleted", channel(PUBLIC_ID)],
    [
      "is private",
      channel(STAFF_ID, { isPublic: false, holds: [parent("secret")] }),
    ],
    [
      "is in an age-restricted channel",
      channel("31", { nsfw: true, holds: [parent("secret")] }),
    ],
    [
      "is a notice Discord wrote",
      channel(PUBLIC_ID, { holds: [parent("secret", { system: true })] }),
    ],
  ])("is left out when it %s", async (_name, source) => {
    knows(source);
    await added(makeReacted([{ by: people(5) }], replyTo(source.id)));
    expect(JSON.stringify(sent())).not.toContain("secret");
    expect(quoteIn(sent()[0])).toBeUndefined();
  });
});

describe("pictures and other media", () => {
  const SOURCE = "https://discord.com/channels/1/2/3";

  async function post(overrides: object) {
    await added(makeReacted([{ by: people(5) }], overrides));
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

  it("links to a spoiler picture instead of showing it", async () => {
    const attachments = media(
      ["SPOILER_end.png", "image/png"],
      ["flagged.png", "image/png"],
      ["plain.png", "image/png"],
    );
    attachments.get("1")!.flags.add(AttachmentFlags.IsSpoiler);
    const embeds = await post({ attachments });
    expect(embeds.map(({ image }) => image?.url)).toEqual([
      "https://cdn.test/plain.png",
    ]);
    expect(field(embeds[0], "Attachments")).toBe(
      `[See the 2 spoiler pictures](${SOURCE})`,
    );
  });

  it("links to a quoted spoiler picture, too", async () => {
    const attachments = media(["SPOILER_end.png", "image/png"]);
    const quoted = parent("the end", { attachments });
    knows(channel(PUBLIC_ID, { holds: [quoted] }));
    const [card] = await post(replyTo(PUBLIC_ID));
    expect(card.image).toBeUndefined();
    expect(field(card, "Attachments")).toBe(
      `[See the spoiler picture](${quoted.url})`,
    );
  });

  it("links to a video instead of putting it where a picture goes", async () => {
    const [card, ...rest] = await post({
      attachments: media(["clip.mp4", "video/mp4"]),
    });
    expect(rest).toEqual([]);
    expect(card.image).toBeUndefined();
    expect(field(card, "Attachments")).toBe(`[Watch the video](${SOURCE})`);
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

  it("shows the animation behind a Tenor link, unless it is a spoiler", async () => {
    const link = "https://tenor.com/view/cat-1";
    const [card] = await post({ content: `${link} lol` });
    expect(card.image?.url).toBe("https://tenor.test/a.gif");

    highlights.send.mockClear();
    const [hidden] = await post({
      id: `${messageId}0`,
      content: `||${link}||`,
    });
    expect(hidden.image).toBeUndefined();
  });
});

it("leads to the message it shows", async () => {
  await added(makeReacted([{ by: people(5) }]));
  const [{ components }] = highlights.send.mock.calls[0];
  expect(components[0].toJSON().components).toMatchObject([
    { label: "Jump to message", url: "https://discord.com/channels/1/2/3" },
  ]);
});

describe("a highlight already posted", () => {
  it("is edited, with its whole gallery, and earns no second bonus", async () => {
    const attachments = media(["1.png", "image/png"], ["2.png", "image/png"]);
    await added(makeReacted([{ by: people(5) }], { attachments }));
    await added(makeReacted([{ by: people(6) }], { attachments }));
    expect(highlights.send).toHaveBeenCalledTimes(1);
    expect(edited()).toHaveLength(2);
    expect(reactionsOf(edited()[0])).toContain("6 people reacted");
    expect(grantHighlightBonus).toHaveBeenCalledTimes(1);
  });

  it("is edited, not posted again, when Mongo did not take it", async () => {
    const noPrimary = new Error("no primary");
    vi.spyOn(cards, "updateOne").mockRejectedValueOnce(noPrimary);
    await added(makeReacted([{ by: people(5) }]));
    expect(cards.documents).toEqual([]);
    await added(makeReacted([{ by: people(6) }]));
    expect(highlights.send).toHaveBeenCalledTimes(1);
    expect(highlights.edit).toHaveBeenCalledTimes(1);
  });

  it("follows removed reactions down", async () => {
    posted();
    await takenBack(makeReacted([{ by: people(3) }]));
    expect(reactionsOf(edited()[0])).toBe("🔥 3\n3 people reacted");
  });

  it("goes up again from three to four after a restart", async () => {
    posted();
    await added(makeReacted([{ by: people(4) }]));
    expect(reactionsOf(edited()[0])).toBe("🔥 4\n4 people reacted");
    expect(highlights.send).not.toHaveBeenCalled();
  });

  it("follows when a moderator clears one emoji, or all of them", async () => {
    posted();
    const left = makeReacted([{ by: people(2) }]);
    client.emit(Events.MessageReactionRemoveEmoji, { message: left });
    await settle();
    expect(reactionsOf(edited()[0])).toBe("🔥 2\n2 people reacted");

    const bare = makeReacted([]);
    client.emit(Events.MessageReactionRemoveAll, bare, new Collection());
    await settle();
    expect(reactionsOf(edited()[0])).toBe("0 people reacted");
    expect(syncReactionsToMongo.mock.calls.map(([message]) => message)).toEqual(
      [left, bare],
    );
  });

  it("is never posted by a removal, not even again after it was deleted", async () => {
    await takenBack(makeReacted([{ by: people(8) }]));
    posted();
    highlights.edit.mockRejectedValue(refusal("UnknownMessage"));
    await takenBack(makeReacted([{ by: people(8) }]));
    expect(highlights.send).not.toHaveBeenCalled();
  });
});
