// "Lupos: This Is Me": only one's own picture, checked, made small, and
// without what the camera wrote into it.

import {
  askAboutLooks,
  GUILD_ID,
  keepLook,
  lookOf,
  VESPER,
  YAMZ,
} from "./support/lookScene.ts";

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

const give = (by: string, contentType = "image/png") =>
  giveLuposMyPicture({
    guildId: GUILD_ID,
    user: { id: by },
    targetMessage: {
      id: "55",
      author: { id: VESPER },
      attachments: new Collection([
        ["0", { url: "https://cdn.test/me.png", contentType }],
      ]),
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
    expect(photo).toMatchObject({ messageId: "55" });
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

  it("keeps nothing for somebody who switched looks off", async () => {
    keepLook(VESPER, { off: "subject" });
    expect(await give(VESPER)).toContain("switched off");
    expect(lookOf(VESPER)?.photo).toBeNull();
  });
});
