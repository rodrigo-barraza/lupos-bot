// ============================================================
// HighlightRefill.test.ts — cards that were posted empty
// ============================================================

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { APIEmbed, Client, Message } from "discord.js";
import {
  PUBLIC_ID,
  STAFF_ID,
  cards,
  channel,
  client,
  edited,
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

const refill = (apply: boolean) =>
  refillHighlights(client as unknown as Client, { apply });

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
