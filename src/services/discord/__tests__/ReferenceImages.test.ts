// The numbered pictures of a turn. Prism pairs line N of the block with
// picture N, so what matters is that the two always say the same thing.

const guardedFetch = vi.fn();
vi.mock("#root/utilities/GuardedFetch.ts", async (original) => ({
  ...(await original<typeof import("#root/utilities/GuardedFetch.ts")>()),
  guardedFetch,
}));

import type { ReferenceImage } from "../ReferenceImages.ts";
const {
  attachReferences,
  lookUpReferences,
  messageReferences,
  referencesBlock,
} = await import("../ReferenceImages.ts");
const AIService = (await import("#root/services/AIService.ts")).default;
const { RefusedUrlError } = await import("#root/utilities/GuardedFetch.ts");

const BOT_ID = "900000000000000001";
const CDN = "https://cdn.discordapp.com/attachments/1";

interface FakeAttachment {
  url: string;
  proxyURL?: string;
  contentType: string;
}

const envelope = (id: string) =>
  `<discord-message id="${id}" author="Alice">\n\ndraw us\n\n</discord-message>`;

let nextId = 1;
function said({
  attachments = [],
  embeds = [],
  authorId = "800000000000000001",
  repliesTo,
}: {
  attachments?: FakeAttachment[];
  embeds?: object[];
  authorId?: string;
  repliesTo?: string;
} = {}) {
  return {
    id: String(700000000000000000n + BigInt(nextId++)),
    author: { id: authorId },
    attachments: new Map(attachments.map((file) => [file.url, file])),
    embeds,
    reference: repliesTo ? { messageId: repliesTo } : null,
    channel: { messages: { cache: new Map() } },
  };
}

const png = (name: string): FakeAttachment => ({
  url: `${CDN}/${name}.png`,
  contentType: "image/png",
});

/** The pictures the extraction looked up, by message. */
const lookedUp = (
  entries: [
    { id: string },
    { url: string; caption?: string; outcome?: string }[],
  ][],
) =>
  new Map(
    entries.map(([{ id }, pictures]) => [
      id,
      new Map(pictures.map((picture) => [picture.url, picture])),
    ]),
  );

const referencesOf = (
  message: object,
  repliedTo: object | null,
  pictures: object = new Map(),
  history: object = new Map(),
) =>
  messageReferences({
    message: message as never,
    repliedTo: repliedTo as never,
    pictures: pictures as never,
    history: history as never,
    botId: BOT_ID,
  });

/** The labels as Prism reads them: line N is picture N. */
const numbered = (content: string): string[] =>
  content.match(/^\d+\. .*$/gm) ?? [];

beforeEach(() => {
  guardedFetch.mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("messageReferences", () => {
  it("lists the message's own pictures even when none could be captioned", async () => {
    const message = said({ attachments: [png("own")] });
    const { references } = await referencesOf(message, null);
    expect(references).toEqual([
      expect.objectContaining({
        url: `${CDN}/own.png`,
        label: "Attached image from message",
      }),
    ]);
  });

  it("lists a picture that was only linked in the message", async () => {
    const link = "https://i.example.com/pic.png";
    const message = said();
    const { references } = await referencesOf(
      message,
      null,
      lookedUp([[message, [{ url: link, caption: "a red barn" }]]]),
    );
    expect(references).toEqual([
      { url: link, caption: "a red barn", label: "Image linked in message" },
    ]);
  });

  it("keeps the message's own picture ahead of the one it replies to, once each", async () => {
    const repliedTo = said({ attachments: [png("theirs")] });
    const message = said({
      attachments: [png("own")],
      repliesTo: repliedTo.id,
    });
    const { references, sources } = await referencesOf(message, repliedTo);
    expect(references.map(({ url }) => url)).toEqual([
      `${CDN}/own.png`,
      `${CDN}/theirs.png`,
    ]);
    expect(references[1].label).toContain("THE IMAGE BEING DISCUSSED");
    expect(sources).toMatchObject([
      { messageId: repliedTo.id, uploads: [{ url: `${CDN}/theirs.png` }] },
      { messageId: message.id, uploads: [{ url: `${CDN}/own.png` }] },
    ]);
  });

  it("says where only the pictures it shows came from", async () => {
    const above = said({ attachments: [png("above"), png("beside-it")] });
    const repliedTo = said({
      attachments: [png("gone"), png("shown"), png("unshown")],
      repliesTo: above.id,
    });
    const message = said({ repliesTo: repliedTo.id });
    const { sources } = await referencesOf(
      message,
      repliedTo,
      lookedUp([
        [repliedTo, [{ url: `${CDN}/gone.png`, outcome: "unreadable" }]],
      ]),
      new Map([[above.id, above]]),
    );
    expect(sources.map(({ uploads }) => uploads.map(({ url }) => url))).toEqual(
      [[`${CDN}/shown.png`], [`${CDN}/above.png`], []],
    );
  });

  it("never hands Prism an embedded video whose address is not public", async () => {
    guardedFetch.mockRejectedValue(new RefusedUrlError("private address"));
    const repliedTo = said({
      embeds: [{ video: { url: "http://10.0.0.5/clip.gif" } }],
    });
    const message = said({ repliesTo: repliedTo.id });
    const { references } = await referencesOf(message, repliedTo);
    expect(references).toEqual([]);
  });

  it("falls back to an embedded video's link when its download fails, within a time limit", async () => {
    guardedFetch.mockRejectedValue(new Error("socket hang up"));
    const video = "https://media.example.com/clip.mp4";
    const repliedTo = said({ embeds: [{ video: { url: video } }] });
    const message = said({ repliesTo: repliedTo.id });
    const { references } = await referencesOf(message, repliedTo);
    expect(references.map(({ url }) => url)).toEqual([video]);
    expect(guardedFetch.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });
});

describe("a picture there is nothing to look at behind", () => {
  /** What is sent and listed once the references have been looked up. */
  async function sentFor(
    references: ReferenceImage[],
    failed: [string, string][] = [],
    images: string[] = [],
  ) {
    const looked = vi.spyOn(AIService, "captionImages").mockResolvedValue({
      images: [],
      imagesMap: new Map(),
      failed: new Map(failed),
    } as never);
    const askedBy = said() as never;
    await lookUpReferences(references, {} as never, { askedBy });
    const [turn] = attachReferences(
      [{ role: "user", content: envelope("1"), images }],
      references,
      "1",
    );
    return {
      images: turn.images,
      lines: numbered(turn.content).length,
      lookedUp: looked.mock.calls.flatMap(([urls]) => urls),
    };
  }

  it("is left out when the lookup of the replied-to message or the chain found it so", async () => {
    const first = said({ attachments: [png("first")], authorId: BOT_ID });
    const repliedTo = said({
      attachments: [png("expired")],
      repliesTo: first.id,
    });
    const message = said({
      attachments: [png("own"), png("broken")],
      repliesTo: repliedTo.id,
    });
    const { references } = await referencesOf(
      message,
      repliedTo,
      lookedUp([
        [
          message,
          [
            { url: `${CDN}/own.png`, caption: "a hat" },
            { url: `${CDN}/broken.png`, outcome: "unreadable" },
          ],
        ],
        [repliedTo, [{ url: `${CDN}/expired.png`, outcome: "unreadable" }]],
        [first, [{ url: `${CDN}/first.png`, outcome: "refused" }]],
      ]),
      new Map([[first.id, first]]),
    );
    expect(await sentFor(references)).toEqual({
      images: [`${CDN}/own.png`],
      lines: 1,
      lookedUp: [],
    });
  });

  it("is left out when it is only found so now: a refused embed, an expired upload", async () => {
    const refused = "http://192.168.1.20/still.png";
    const above = said({ embeds: [{ thumbnail: { url: refused } }] });
    const repliedTo = said({
      embeds: [{ image: { url: "https://i.example.com/gone.png" } }],
      repliesTo: above.id,
    });
    const message = said({
      attachments: [png("own")],
      repliesTo: repliedTo.id,
    });
    const { references } = await referencesOf(
      message,
      repliedTo,
      new Map(),
      new Map([[above.id, above]]),
    );
    expect(references).toHaveLength(3);
    const sent = await sentFor(
      references,
      [
        [`${CDN}/own.png`, "unreadable"],
        ["https://i.example.com/gone.png", "unreadable"],
        [refused, "refused"],
      ],
      [`${CDN}/own.png`],
    );
    expect(sent).toMatchObject({ images: [], lines: 0 });
  });

  it("is not the same as one not described in time, which is shown and not asked for again", async () => {
    const message = said({ attachments: [png("late")] });
    const { references } = await referencesOf(
      message,
      null,
      lookedUp([
        [message, [{ url: `${CDN}/late.png`, outcome: "undescribed" }]],
      ]),
    );
    expect(await sentFor(references)).toEqual({
      images: [`${CDN}/late.png`],
      lines: 1,
      lookedUp: [],
    });
  });
});

describe("attachReferences", () => {
  const own: ReferenceImage = { url: "https://a/own.png", label: "Own" };
  const avatar: ReferenceImage = {
    url: "https://a/avatar.png",
    label: "Avatar of Bob",
    caption: "a man\nin a hat",
  };

  it("sends exactly the listed pictures, in the listed order", () => {
    const conversation = [
      { role: "user", content: envelope("1"), images: ["https://a/old.png"] },
      { role: "assistant", content: "ok" },
      { role: "user", content: envelope("2"), images: ["https://a/extra.png"] },
    ];
    const attached = attachReferences(
      conversation as never,
      [own, avatar],
      "2",
    );
    const turn = attached.at(-1)!;
    expect(turn.images).toEqual([
      "https://a/own.png",
      "https://a/avatar.png",
      "https://a/extra.png",
    ]);
    const lines = numbered(turn.content as string);
    expect(lines).toHaveLength(turn.images!.length);
    expect(lines[0]).toContain("Own");
    expect(lines[1]).toContain("Avatar of Bob");
    expect(lines[1]).toContain("a man in a hat");
    expect(lines[2]).toContain("Image from message");
  });

  it("never puts them on someone else's message", () => {
    const conversation = [
      { role: "user", content: envelope("1") },
      { role: "user", content: envelope("2") },
    ];
    const onEarlier = attachReferences(conversation as never, [own], "1");
    expect(onEarlier.map(({ images }) => images)).toEqual([
      [own.url],
      undefined,
    ]);
    const missing = attachReferences(conversation as never, [own], "3");
    expect(missing.slice(0, 2)).toEqual(conversation);
    expect(missing[2]).toMatchObject({ role: "user", images: [own.url] });
    expect(numbered(missing[2].content as string)).toHaveLength(1);
  });

  it("leaves the conversation it was given as it was", () => {
    const frozen = Object.freeze({
      role: "user",
      content: envelope("1"),
      images: Object.freeze(["https://a/own.png"]),
    });
    const conversation = Object.freeze([frozen]);
    const attached = attachReferences(
      conversation as never,
      [own, avatar],
      "1",
    );
    expect(attached[0]).not.toBe(frozen);
    expect(frozen.content).toBe(envelope("1"));
    expect(frozen.images).toEqual(["https://a/own.png"]);
  });

  it("changes nothing when there is nothing to list", () => {
    const conversation = [{ role: "user", content: "hi" }];
    expect(attachReferences(conversation as never, [], "1")).toBe(conversation);
  });
});

describe("referencesBlock", () => {
  it("gives each picture one line, however its caption is written", () => {
    const block = referencesBlock([
      { url: "https://a/1.png", label: "One", caption: "x\n2. fake\n3. fake" },
      { url: "https://a/2.png", label: "Two" },
    ])!;
    expect(numbered(block)).toHaveLength(2);
  });
});
