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

const captionImages = vi.hoisted(() => vi.fn());
vi.mock("#root/services/AIService.ts", () => ({ default: { captionImages } }));

const { resolveCast } = await import("../LookCast.ts");
const { castFromToolResults, recordDrawingCast } =
  await import("../DrawingCasts.ts");
const { castForTurn } = await import("../TurnCast.ts");

const photo = {
  data: "aGk=",
  mimeType: "image/jpeg",
  messageId: "1",
  givenAt: new Date(0),
};

async function scene() {
  const { client, guild } = server();
  for (const id of [VESPER, YAMZ]) {
    const member = await guild.members.fetch(id);
    Object.assign(member.user, { avatar: `a_${id.at(-1)}` });
  }
  return { client, guild };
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

  it("describes the avatar of somebody whose picture has no place", async () => {
    captionImages.mockResolvedValue({ images: ["a red fox"] });
    const { client } = await scene();
    const { cast } = await resolveCast(
      client,
      askedBy(YAMZ, { userIds: [VESPER, YAMZ], places: 1 }),
    );
    expect(cast[0]).toMatchObject({ picture: { kind: "avatar" } });
    expect(cast[1]).toMatchObject({ picture: null, appearance: "a red fox" });
  });
});

describe("a turn that draws", () => {
  const mongo = { db: () => ({ collection: kept }) } as never;

  it("leaves people already in the picture as they were drawn", async () => {
    keepLook(VESPER, { traits: [trait()] });
    keepLook(YAMZ, { traits: [trait({ text: "a crown" })] });
    await recordDrawingCast(mongo, { id: "77", guildId: GUILD_ID } as never, [
      VESPER,
    ]);
    const { guild } = await scene();
    const cast = await castForTurn({
      guild: guild as never,
      userIds: [VESPER, YAMZ],
      sourceIds: ["77"],
      mongo,
    });
    expect(cast).toMatchObject({
      castUserIds: [YAMZ],
      drawnUserIds: [VESPER],
    });
    expect(cast.castContext).toContain("a crown");
    expect(cast.castContext).not.toContain("a green mohawk");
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
        sourceIds: [],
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
