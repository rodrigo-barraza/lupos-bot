// What the night takes out, and the looks he had before anyone could tell
// him: moved once, and not again after they are struck.

import {
  CHANNEL_ID,
  GUILD_ID,
  keepLook,
  kept,
  lookOf,
  NOW,
  say,
  server,
  trait,
  VESPER,
  YAMZ,
} from "./support/lookScene.ts";

vi.mock("#root/config.ts", () => ({
  default: { GUILD_ID_PRIMARY: "100000000000000001" },
}));

const { tidyLooks, withdrawMessages } = await import("../LookUpkeep.ts");
const { moveLoreLooks } = await import("../LoreLooks.ts");
const { updateLook } = await import("../LookStore.ts");

const source = (messageId: string) => ({ messageId, channelId: "6" });

describe("tidying", () => {
  it("drops what was said in a message that is deleted by now", async () => {
    kept("Messages").documents.push({ id: "gone", isDeleted: true });
    keepLook(VESPER, {
      traits: [
        trait({ text: "a log", sources: [source("gone")] }),
        trait({ part: "face", text: "a grin", sources: [source("there")] }),
        trait({ part: "body", text: "from the lore", origin: "lore" }),
      ],
      photo: {
        data: "aGk=",
        mimeType: "image/jpeg",
        messageId: "gone",
        channelId: "6",
        givenAt: new Date(NOW),
      },
    });
    kept("PersonLookObservations").documents.push(
      { messageId: "gone" },
      { messageId: "there" },
    );
    await tidyLooks(server().client);
    expect(lookOf(VESPER)?.traits.map(({ text }) => text)).toEqual([
      "a grin",
      "from the lore",
    ]);
    expect(lookOf(VESPER)?.photo).toBeNull();
    expect(kept("PersonLookObservations").documents).toEqual([
      { messageId: "there" },
    ]);
  });

  it("takes what came from a message as it is deleted", async () => {
    const photo = {
      data: "aGk=",
      mimeType: "image/jpeg",
      messageId: "photo",
      channelId: CHANNEL_ID,
      givenAt: new Date(NOW),
    };
    keepLook(VESPER, {
      traits: [
        trait({
          text: "a log",
          origin: "lupos",
          sources: [source("one"), source("two")],
        }),
      ],
      photo,
    });
    kept("PersonLookObservations").documents.push({ messageId: "one" });
    await withdrawMessages(["one"]);
    expect(lookOf(VESPER)?.traits[0].sources).toEqual([source("two")]);
    expect(lookOf(VESPER)?.photo).toEqual(photo);
    expect(kept("PersonLookObservations").documents).toEqual([]);
    await withdrawMessages(["two", "photo"]);
    expect(lookOf(VESPER)).toMatchObject({ traits: [], photo: null });
  });

  it("drops a photo whose message Discord no longer has", async () => {
    const photo = {
      data: "aGk=",
      mimeType: "image/jpeg",
      messageId: say(VESPER, 1),
      channelId: CHANNEL_ID,
      givenAt: new Date(NOW),
    };
    keepLook(VESPER, { photo });
    const { client, channel } = server();
    const answers = (code: number | null) =>
      channel.messages.fetch.mockImplementation(async () => {
        if (code) throw Object.assign(new Error("no"), { code });
        return {} as never;
      });
    for (const code of [null, 500]) {
      answers(code);
      await tidyLooks(client);
      expect(lookOf(VESPER)?.photo).toEqual(photo);
    }
    answers(10008);
    await tidyLooks(client);
    expect(lookOf(VESPER)?.photo).toBeNull();
  });

  it("forgets who left, and nobody because Discord didn't answer", async () => {
    const gone = "300000000000000008";
    keepLook(gone, { traits: [trait()] });
    keepLook(VESPER, { traits: [trait()] });
    const { client, guild } = server();
    const fetch = guild.members.fetch.getMockImplementation()!;
    guild.members.fetch.mockImplementation(async (userId: string) => {
      if (userId === VESPER) throw new Error("503");
      return fetch(userId);
    });
    await tidyLooks(client);
    expect(lookOf(gone)).toBeUndefined();
    expect(lookOf(VESPER)).toBeDefined();
  });
});

describe("the looks from the lore", () => {
  it("are written once: one that was struck does not come back", async () => {
    const monad = "217835744545341440";
    await moveLoreLooks();
    expect(lookOf(monad)?.traits[0]).toMatchObject({
      origin: "lore",
      text: "Wario from the Nintendo games",
    });
    await updateLook(GUILD_ID, monad, (look) => ({ ...look, traits: [] }));
    await moveLoreLooks();
    expect(lookOf(monad)?.traits).toEqual([]);
    expect(lookOf(YAMZ)).toBeUndefined();
  });
});
