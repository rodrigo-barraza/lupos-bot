// The people of a drawing: their look in a line, one picture each, and who
// was in the drawing already.

import {
  askedBy,
  GUILD_ID,
  keepLook,
  kept,
  server,
  trait,
  VESPER,
  YAMZ,
} from "./support/lookScene.ts";

import { ChannelType } from "discord.js";

import type { DrawingSources } from "#root/services/looks/DrawingCasts.ts";

const captionImages = vi.hoisted(() => vi.fn());
vi.mock("#root/services/AIService.ts", () => ({ default: { captionImages } }));

const { resolveCast } = await import("../LookCast.ts");
const { castFromToolResults, recordDrawingCast } =
  await import("../DrawingCasts.ts");
const { castForTurn } = await import("../TurnCast.ts");
const { sha256Of } = await import("#root/services/discord/ImageRules.ts");

const photo = {
  data: "aGk=",
  mimeType: "image/jpeg",
  messageId: "1",
  channelId: "6",
  givenAt: new Date(0),
};

async function scene() {
  const { client, guild, channel } = server();
  for (const id of [VESPER, YAMZ]) {
    const member = await guild.members.fetch(id);
    Object.assign(member.user, { avatar: `a_${id.at(-1)}` });
  }
  return { client, guild, channel };
}

describe("POST /guild/look/cast", () => {
  it("gives a photo before an avatar, and says who is another body", async () => {
    keepLook(VESPER, {
      traits: [trait({ part: "body", text: "a log", effect: "replaces" })],
      photo,
    });
    const { client } = await scene();
    const { cast } = await resolveCast(
      client,
      askedBy(YAMZ, { userIds: [VESPER, YAMZ, "300000000000000077"] }),
    );
    expect(cast).toEqual([
      {
        userId: VESPER,
        name: "Vesper",
        look: "body: a log, in place of their own body",
        bodyReplaced: true,
        picture: { kind: "photo", url: "data:image/jpeg;base64,aGk=" },
      },
      expect.objectContaining({
        userId: YAMZ,
        look: null,
        bodyReplaced: false,
        picture: { kind: "avatar", url: expect.stringContaining(YAMZ) },
      }),
    ]);
  });

  it("tells only somebody who can read the conversation", async () => {
    keepLook(VESPER, { photo });
    const { client, channel } = await scene();
    const ask = () => resolveCast(client, askedBy(YAMZ, { userIds: [VESPER] }));
    channel.type = ChannelType.PrivateThread;
    const isIn = vi.fn();
    const members = { cache: new Map(), fetch: isIn };
    Object.assign(channel, { members });
    isIn.mockRejectedValueOnce(new Error("Unknown Member"));
    await expect(ask()).rejects.toThrow("can't read");
    isIn.mockResolvedValueOnce({ id: YAMZ });
    await expect(ask()).resolves.toMatchObject({ cast: [{ name: "Vesper" }] });
  });

  it("puts the avatar in words when asked, never the photo", async () => {
    captionImages.mockResolvedValue({ images: ["a red fox"] });
    keepLook(VESPER, { photo });
    const { client } = await scene();
    const { cast } = await resolveCast(
      client,
      askedBy(YAMZ, { userIds: [VESPER], inWords: true }),
    );
    expect(cast).toEqual([
      expect.objectContaining({ picture: null, appearance: "a red fox" }),
    ]);
    expect(cast[0]).not.toHaveProperty("avatarUrl");
    expect(captionImages.mock.lastCall?.[0]).toEqual([
      expect.stringContaining(`a_${VESPER.at(-1)}`),
    ]);
  });
});

describe("a turn that draws", () => {
  const mongo = { db: () => ({ collection: kept }) } as never;

  it("leaves people already in the picture as they were drawn", async () => {
    keepLook(VESPER, { traits: [trait()] });
    keepLook(YAMZ, { traits: [trait({ text: "a crown" })] });
    await recordDrawingCast(
      mongo,
      { id: "77", guildId: GUILD_ID } as never,
      [VESPER],
      Buffer.from("a drawing"),
    );
    const { guild } = await scene();
    const castFrom = (sources: DrawingSources, userIds = [VESPER, YAMZ]) =>
      castForTurn({ guild: guild as never, userIds, sources, mongo });
    // The message that carries it, or its exact file posted anew.
    for (const sources of [
      { sourceIds: ["77"], uploadHashes: [] },
      { sourceIds: [], uploadHashes: [sha256Of(Buffer.from("a drawing"))] },
    ]) {
      const cast = await castFrom(sources);
      expect(cast).toMatchObject({
        castUserIds: [YAMZ],
        drawnUserIds: [VESPER],
      });
      expect(cast.castContext).toContain("a crown");
      expect(cast.castContext).not.toContain("a green mohawk");
      // "Make it night time" brings nobody in.
      await expect(castFrom(sources, [])).resolves.toEqual({
        castUserIds: [],
        drawnUserIds: [VESPER],
        castContext: null,
      });
    }
  });

  it("goes on without looks when they can't be read", async () => {
    kept("PersonLooks").find = () => {
      throw new Error("no database");
    };
    const { guild } = await scene();
    await expect(
      castForTurn({
        guild: guild as never,
        userIds: [YAMZ],
        sources: { sourceIds: [], uploadHashes: [] },
        mongo,
      }),
    ).resolves.toEqual({
      castUserIds: [YAMZ],
      drawnUserIds: [],
      castContext: null,
    });
  });

  it("takes who was drawn from the last drawing of the turn", () => {
    const drew = (castUserIds: unknown) => ({
      name: "generate_image",
      result: { castUserIds },
    });
    expect(
      castFromToolResults([
        drew([VESPER]),
        drew([YAMZ, "nobody"]),
        { name: "search_web", result: { castUserIds: [VESPER] } },
        null,
      ]),
    ).toEqual([YAMZ]);
  });
});
