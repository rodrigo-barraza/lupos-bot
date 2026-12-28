// "Lupos: This Is Me": only one's own picture, checked, made small, and
// without what the camera wrote into it.

import {
  askAboutLooks,
  CHANNEL_ID,
  deleteMessages,
  GUILD_ID,
  keepLook,
  lookOf,
  VESPER,
  YAMZ,
} from "./support/lookScene.ts";

import { crc32 } from "node:zlib";

import { Collection } from "discord.js";
import sharp from "sharp";

const guardedFetch = vi.hoisted(() => vi.fn());
vi.mock("#root/utilities/GuardedFetch.ts", () => ({
  guardedFetch,
  readCapped: async (response: Response) =>
    Buffer.from(await response.arrayBuffer()),
}));

const { giveLuposMyPicture } =
  await import("#root/commands/context/thisIsMe.ts");

const attached = (contentType: string, name = "me") => ({
  url: `https://cdn.test/${name}`,
  contentType,
});

const give = (
  by: string,
  contentType = "image/png",
  attachments = [attached(contentType)],
  messageId = "55",
) =>
  giveLuposMyPicture({
    guildId: GUILD_ID,
    user: { id: by },
    targetMessage: {
      id: messageId,
      channelId: CHANNEL_ID,
      author: { id: VESPER },
      attachments: new Collection(
        attachments.map((attachment, index) => [String(index), attachment]),
      ),
    },
  } as never);

beforeEach(async () => {
  const picture = await sharp({
    create: { width: 1600, height: 800, channels: 3, background: "#884422" },
  })
    .withExif({ IFD0: { Artist: "Somebody Real" } })
    .png()
    .toBuffer();
  guardedFetch
    .mockReset()
    .mockImplementation(async () => new Response(new Uint8Array(picture)));
});

describe("giving him a picture", () => {
  it("keeps a small copy with nothing of the camera's in it", async () => {
    expect(await give(VESPER)).toContain("will draw you from this picture");
    const { photo } = lookOf(VESPER)!;
    const bytes = Buffer.from(photo!.data, "base64");
    expect(await sharp(bytes).metadata()).toMatchObject({
      format: "jpeg",
      width: 768,
      height: 384,
    });
    expect((await sharp(bytes).metadata()).exif).toBeUndefined();
    expect(photo).toMatchObject({ messageId: "55", channelId: CHANNEL_ID });
  });

  it("refuses somebody else's, a moving one, and one the check won't pass", async () => {
    expect(await give(YAMZ)).toContain("not your message");
    expect(await give(VESPER, "image/gif")).toContain("no still picture");
    askAboutLooks.mockResolvedValue({ problem: "child" });
    expect(await give(VESPER)).toContain("under 18");
    askAboutLooks.mockRejectedValue(new Error("timeout"));
    expect(await give(VESPER)).toContain("couldn't check");
    expect(lookOf(VESPER)).toBeUndefined();
  });

  it("passes over a WebP that moves for the still one beside it", async () => {
    const frame = (background: string) =>
      sharp({ create: { width: 8, height: 8, channels: 3, background } })
        .png()
        .toBuffer();
    const moving = await sharp(
      [await frame("#ff0000"), await frame("#0000ff")],
      { join: { animated: true } },
    )
      .webp()
      .toBuffer();
    const still = guardedFetch.getMockImplementation()!;
    guardedFetch.mockImplementation(async (url: string) =>
      url.endsWith("moving") ? new Response(new Uint8Array(moving)) : still(),
    );
    const webp = attached("image/webp", "moving");
    expect(await give(VESPER, "", [webp])).toContain("no still picture");
    expect(await give(VESPER, "", [webp, attached("image/png")])).toContain(
      "will draw you",
    );
    const bytes = Buffer.from(lookOf(VESPER)!.photo!.data, "base64");
    expect((await sharp(bytes).metadata()).width).toBe(768);
  });

  it("tells a PNG that moves by its chunks, not by the words in it", async () => {
    const still = guardedFetch.getMockImplementation()!;
    const png = Buffer.from(await (await still()).arrayBuffer());
    const chunk = (type: string, data: string) => {
      const length = Buffer.alloc(4);
      length.writeUInt32BE(data.length);
      const body = Buffer.from(type + data, "latin1");
      const checksum = Buffer.alloc(4);
      checksum.writeUInt32BE(crc32(body));
      return Buffer.concat([length, body, checksum]);
    };
    const header = 33;
    const withChunks = (...chunks: Buffer[]) =>
      Buffer.concat([png.subarray(0, header), ...chunks, png.subarray(header)]);
    const control = chunk("acTL", "\0\0\0\x02\0\0\0\0");
    const pictures: Record<string, Buffer> = {
      moving: withChunks(control),
      hidden: withChunks(chunk("tEXt", "Comment\0IDAT"), control),
      wordy: withChunks(chunk("tEXt", "Comment\0acTL")),
    };
    guardedFetch.mockImplementation(async (url: string) => {
      const picture = pictures[url.split("/").at(-1)!];
      return new Response(new Uint8Array(picture));
    });
    const [moving, hidden, wordy] = Object.keys(pictures).map((name) =>
      attached("image/png", name),
    );
    expect(await give(VESPER, "", [moving, hidden])).toContain(
      "no still picture",
    );
    expect(askAboutLooks).not.toHaveBeenCalled();
    expect(await give(VESPER, "", [moving, wordy])).toContain("will draw you");
    expect(guardedFetch).toHaveBeenLastCalledWith(wordy.url, expect.anything());
  });

  it("keeps nothing of a message deleted while it is checked", async () => {
    askAboutLooks.mockImplementationOnce(async () => {
      await deleteMessages("56");
      return { problem: "none" };
    });
    expect(await give(VESPER, "image/png", undefined, "56")).toContain(
      "was deleted",
    );
    expect(lookOf(VESPER)).toBeUndefined();
  });

  it("keeps nothing for somebody who switched looks off", async () => {
    keepLook(VESPER, { off: "subject" });
    expect(await give(VESPER)).toContain("switched off");
    expect(lookOf(VESPER)?.photo).toBeNull();
  });
});
