// ============================================================
// HighlightRefill.test.ts — cards that were posted empty
// ============================================================

import { beforeEach, describe, expect, it, vi } from "vitest";
import { Collection, Embed, EmbedType, MessageReferenceType } from "discord.js";
import type { APIEmbed, Client, Message } from "discord.js";
import {
  PUBLIC_ID,
  STAFF_ID,
  cards,
  channel,
  client,
  edited,
  emptyMedia,
  highlights,
  knows,
  makeReacted,
  media,
  people,
  posted,
  refusal,
  useHighlightScene,
} from "./support/highlightScene.ts";

const { refillHighlights } = await import("../HighlightRefill.ts");

useHighlightScene();

const refresh = vi.fn(async () => {});
const refill = (apply: boolean) =>
  refillHighlights(client as unknown as Client, { apply, refresh });

/** The card in the channel, as an embed was received. */
const shows = (embed: Partial<APIEmbed>) =>
  highlights.fetch.mockResolvedValue({ embeds: [{ fields: [], ...embed }] });

const holding = (overrides: object = {}, id = PUBLIC_ID) => {
  const held: Message[] = [];
  const home = channel(id, { isPublic: id === PUBLIC_ID, holds: held });
  held.push(
    makeReacted([{ by: people(6) }], {
      id: "here",
      channel: home,
      channelId: id,
      ...overrides,
    }),
  );
  knows(home);
};

describe("refilling #highlights", () => {
  beforeEach(() => {
    posted({ messageId: "here" });
    shows({ fields: [{ name: "Reactions", value: "🔥 5" }] });
  });

  it("draws an empty card again, only where asked to", async () => {
    holding();
    const counts = { cards: 1, blank: 1, refilled: 1, failed: 0 };
    expect(await refill(false)).toEqual(counts);
    expect(highlights.edit).not.toHaveBeenCalled();

    expect(await refill(true)).toEqual(counts);
    expect(edited()[0].description).toBe("look at this");
    expect(highlights.send).not.toHaveBeenCalled();
  });

  it.each([
    ["text", { description: "look" }],
    ["a picture", { image: { url: "https://cdn.test/1.png" } }],
    ["a video", { fields: [{ name: "Attachments", value: "Watch" }] }],
  ])("leaves a card with %s alone", async (_name, embed) => {
    holding();
    shows(embed);
    expect(await refill(true)).toMatchObject({ blank: 0, refilled: 0 });
    expect(highlights.edit).not.toHaveBeenCalled();
  });

  it("refills a card whose message is only a picture", async () => {
    holding({ content: "", attachments: media(["1.png", "image/png"]) });
    expect(await refill(true)).toMatchObject({ refilled: 1 });
    expect(edited()[0].image?.url).toBe("https://cdn.test/1.png");
  });

  it("shows a poll's question and answers", async () => {
    const poll = {
      question: { text: "Which boss?" },
      answers: new Collection([
        [1, { text: "Ragnaros", emoji: null }],
        [2, { text: "Onyxia", emoji: { toString: () => "🐉" } }],
      ]),
    };
    holding({ content: "", poll });
    expect(await refill(false)).toMatchObject({ refilled: 1 });
    expect(await refill(true)).toMatchObject({ refilled: 1 });
    expect(edited()[0].description).toBe(
      "**Which boss?**\n- Ragnaros\n- 🐉 Onyxia",
    );
  });

  /** An embed as discord.js hands it over. */
  const embedded = (data: APIEmbed): Embed => Reflect.construct(Embed, [data]);
  const results = embedded({
    type: EmbedType.Rich,
    title: "Raid results",
    description: "First kill!",
    fields: [{ name: "Next", value: "Onyxia" }],
    image: { url: "https://cdn.test/kill.png" },
  });
  const said = "**Raid results**\nFirst kill!\n**Next**\nOnyxia";
  const signed = embedded({
    author: { name: "Boss down" },
    footer: { text: "First kill" },
  });
  const preview = embedded({ type: EmbedType.Link, title: "A page" });
  const bot = { id: "bot", username: "Raids", bot: true };

  it.each([
    ["on its own", "", [results], said],
    ["below its text", "Raid team", [results], `Raid team\n${said}`],
    ["in its author and footer", "", [signed], "**Boss down**\n-# First kill"],
    ["but not the preview of a link", "Read this", [preview], "Read this"],
  ])(
    "shows what a bot's embed says %s",
    async (_name, content, embeds, text) => {
      holding({ author: bot, content, embeds });
      expect(await refill(false)).toMatchObject({ refilled: 1 });
      expect(await refill(true)).toMatchObject({ refilled: 1 });
      const [card] = edited();
      expect(card.description).toBe(text);
      expect(card.image?.url).toBe(embeds[0].image?.url);
    },
  );

  it("shows no preview below a member's own words", async () => {
    holding({ embeds: [results] });
    await refill(true);
    expect(edited()[0].description).toBe("look at this");
  });

  const tweet = embedded({
    type: EmbedType.Rich,
    url: "https://x.test/1",
    description: "A post",
  });
  const link = "Look: https://x.test/1";

  it.each([
    ["an embed on its own", "", [results], said],
    ["an embed below its text", "Raid team", [results], `Raid team\n${said}`],
    ["no preview of a link", link, [tweet], link],
  ])("shows of a forward %s", async (_name, content, embeds, text) => {
    const snapshot = {
      ...emptyMedia(),
      ...{ content, embeds, poll: null, author: null },
    };
    holding({
      content: "",
      reference: { messageId: "far", type: MessageReferenceType.Forward },
      messageSnapshots: new Collection([["far", snapshot]]),
    });
    await refill(true);
    const [card] = edited();
    expect(card.description).toBe(`-# Forwarded\n${text}`);
    expect(card.image?.url).toBe(embeds[0].image?.url);
  });

  it("counts the pictures of embeds among those it has no room for", async () => {
    const picture = (name: string) =>
      embedded({ image: { url: `https://cdn.test/${name}.png` } });
    holding({
      author: bot,
      attachments: media(["1.png", "image/png"]),
      embeds: ["2", "3", "4", "5"].map(picture),
    });
    await refill(true);
    expect(edited()).toHaveLength(4);
    expect(edited()[0].fields?.[0].value).toContain("See all 5 pictures");
  });

  it("goes by who may read the channel at that moment", async () => {
    holding();
    refresh.mockImplementationOnce(async () => holding({}, STAFF_ID));
    refresh.mockImplementationOnce(async () => {
      knows(channel(PUBLIC_ID, { isPublic: false }));
    });
    expect(await refill(true)).toMatchObject({ refilled: 1 });
    expect(await refill(true)).toMatchObject({ refilled: 0 });
  });

  it("takes no card away, and does not count one it could not edit", async () => {
    holding();
    highlights.edit.mockRejectedValueOnce(refusal("UnknownMessage"));
    expect(await refill(true)).toMatchObject({ blank: 1, refilled: 0 });
    expect(highlights.delete).not.toHaveBeenCalled();
    expect(highlights.send).not.toHaveBeenCalled();
  });

  it("shows nothing from a channel not everyone can read", async () => {
    cards.documents[0].channelId = STAFF_ID;
    holding({}, STAFF_ID);
    const counts = { cards: 1, blank: 1, refilled: 0, failed: 0 };
    expect(await refill(true)).toEqual(counts);
    expect(highlights.edit).not.toHaveBeenCalled();
    expect(highlights.delete).not.toHaveBeenCalled();
  });

  it("passes over a card a moderator took out, and counts a failure", async () => {
    holding();
    highlights.fetch.mockRejectedValueOnce(refusal("UnknownMessage"));
    expect(await refill(true)).toMatchObject({ blank: 0, failed: 0 });
    vi.mocked(highlights.fetch).mockRejectedValueOnce(new Error("hang up"));
    expect(await refill(true)).toMatchObject({ blank: 0, failed: 1 });
  });
});
