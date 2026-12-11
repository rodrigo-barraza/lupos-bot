// Remix chains: the pictures above the replied-to message ride along
// as references, nearest first, Lupos's own drawings named as his.

import { describe, expect, it, vi } from "vitest";
import { Collection } from "discord.js";
import type { Message } from "discord.js";

import { earlierChainImages, firstPictureOf } from "../ReplyChainImages.ts";
import { REPLY_CHAIN_DEPTH } from "../ConversationExtractor.ts";

const BOT_ID = "1198099566088699904";

function link(
  id: string,
  {
    parent,
    image,
    embedImage,
    authorId = "300000000000000001",
    name = "kash",
  }: {
    parent?: string;
    image?: string;
    embedImage?: string;
    authorId?: string;
    name?: string;
  },
) {
  return {
    id,
    author: { id: authorId, username: name },
    member: { displayName: name },
    reference: parent ? { messageId: parent } : null,
    attachments: new Collection(
      image
        ? [["a", { contentType: "image/png", url: image, proxyURL: "" }]]
        : [],
    ),
    embeds: embedImage ? [{ image: { url: embedImage } }] : [],
    channel: { messages: { cache: new Collection(), fetch: vi.fn() } },
  } as unknown as Message;
}

describe("the pictures up a reply chain", () => {
  it("rides every earlier picture, nearest first, naming his own drawings", async () => {
    const cat = link("1", { image: "https://cdn/cat.png" });
    const throne = link("2", {
      parent: "1",
      embedImage: "https://cdn/throne.png",
      authorId: BOT_ID,
      name: "Lupos",
    });
    const words = link("3", { parent: "2" });
    const replied = link("4", {
      parent: "3",
      image: "https://cdn/replied.png",
    });
    const history = new Collection([cat, throne, words].map((m) => [m.id, m]));
    const images = await earlierChainImages(replied, BOT_ID, history);
    expect(images.map((image) => image.url)).toEqual([
      "https://cdn/throne.png",
      "https://cdn/cat.png",
    ]);
    expect(images[0].label).toContain("2 links above");
    expect(images[0].label).toContain("your own earlier drawing");
    expect(images[1].label).toContain("posted by kash");
    expect(replied.channel.messages.fetch).not.toHaveBeenCalled();
  });

  it("fetches a link the history doesn't hold, and stops at REPLY_CHAIN_DEPTH", async () => {
    const chain = Array.from({ length: REPLY_CHAIN_DEPTH + 3 }, (_, i) =>
      link(String(i + 1), {
        parent: i ? String(i) : undefined,
        image: `https://cdn/${i + 1}.png`,
      }),
    );
    const replied = chain.at(-1)!;
    const byId = new Map(chain.map((m) => [m.id, m]));
    vi.mocked(replied.channel.messages.fetch).mockImplementation((async (
      id: string,
    ) => byId.get(id)) as never);
    for (const m of chain) {
      (m as unknown as { channel: unknown }).channel = replied.channel;
    }
    const images = await earlierChainImages(replied, BOT_ID);
    expect(images).toHaveLength(REPLY_CHAIN_DEPTH);
  });

  it("takes an image attachment before an embed's picture", () => {
    const both = link("9", {
      image: "https://cdn/file.png",
      embedImage: "https://cdn/embed.png",
    });
    expect(firstPictureOf(both)).toBe("https://cdn/file.png");
  });
});
