// Telling Lupos how somebody looks, and taking it back: who may, what is
// kept, and the line that says so.

import {
  askAboutLooks,
  askedBy,
  DAY,
  keepLook,
  kept,
  lookOf,
  MARIN,
  MOD,
  NOW,
  say,
  server,
  trait,
  VESPER,
  YAMZ,
} from "./support/lookScene.ts";

import type { PersonLook } from "#root/services/looks/LookRecord.ts";

const { changeLook, manageLook } = await import("../LookChanges.ts");
const { lookReceiptFor } = await import("../LookReceipt.ts");
const { lookLine } = await import("../LookWords.ts");

const log = {
  userId: VESPER,
  part: "body",
  look: "a wooden log",
  effect: "replaces",
};

const tell = (
  by: string,
  what: Record<string, unknown>,
  number = 1,
  { client } = server(),
) => changeLook(client, askedBy(by, what, number));

const manage = (by: string, what: Record<string, unknown>, number = 1) =>
  manageLook(server().client, askedBy(by, what, number));

const lineFor = (by: string, number = 1) => lookReceiptFor(say(by, number));

describe("telling him", () => {
  it("keeps it for weeks, with a line that says what was kept", async () => {
    await expect(tell(YAMZ, log)).resolves.toMatchObject({
      member: "Vesper",
      look: "a wooden log",
    });
    expect(await lineFor(YAMZ)).toBe(
      "-# look kept: Vesper, body: a wooden log",
    );
    expect(lookLine(lookOf(VESPER) as PersonLook, NOW + 400 * DAY)).toBe(
      "body: a wooden log, in place of their own body",
    );
    expect(lookOf(VESPER)?.traits[0]).toMatchObject({
      origin: "member",
      by: YAMZ,
      held: false,
    });
  });

  it("changes the part it is about and leaves the others", async () => {
    keepLook(VESPER, { traits: [trait(), trait({ part: "body" })] });
    await tell(YAMZ, log);
    expect(
      lookOf(VESPER)?.traits.map(({ part, text }) => [part, text]),
    ).toEqual([
      ["hair", "a green mohawk"],
      ["body", "a wooden log"],
    ]);
  });

  it("takes a part away for an empty look", async () => {
    keepLook(VESPER, { traits: [trait()] });
    await tell(YAMZ, { userId: VESPER, part: "hair", look: "" });
    expect(lookOf(VESPER)?.traits).toEqual([]);
    expect(await lineFor(YAMZ)).toBe("-# look removed: Vesper, hair");
  });

  it("lets what somebody chose for themself stand", async () => {
    await tell(VESPER, { userId: VESPER, part: "hair", look: "blue braids" });
    await expect(
      tell(YAMZ, { userId: VESPER, part: "hair", look: "bald" }),
    ).rejects.toThrow("they set their own hair");
    expect(await lineFor(YAMZ)).toBe(
      "-# look not kept: they set their own hair (Vesper)",
    );
    await manage(VESPER, { userId: VESPER, action: "release" }, 2);
    await tell(YAMZ, { userId: VESPER, part: "hair", look: "bald" }, 2);
    expect(lookOf(VESPER)?.traits.map(({ text }) => text)).toEqual(["bald"]);
  });

  it("keeps three extras at most, the person's own among them", async () => {
    await tell(VESPER, { userId: VESPER, part: "extras", look: "a pipe" });
    await expect(
      tell(YAMZ, { userId: VESPER, part: "extras", look: "a; b; c" }),
    ).rejects.toThrow("only 2 more extras fit");
    await tell(YAMZ, { userId: VESPER, part: "extras", look: "a cat; a hat" });
    expect(lookOf(VESPER)?.traits.map(({ text }) => text)).toEqual([
      "a pipe",
      "a cat",
      "a hat",
    ]);
  });

  it("counts messages, not parts, toward the five a day", async () => {
    for (let number = 1; number <= 5; number++) {
      await tell(YAMZ, log, number);
      await tell(YAMZ, { userId: VESPER, part: "hair", look: "moss" }, number);
    }
    await expect(tell(YAMZ, log, 6)).rejects.toThrow("5 messages a day");
    vi.setSystemTime(NOW + DAY + 1000);
    await expect(tell(YAMZ, log, 7)).resolves.toBeDefined();
  });
});

describe("what he refuses", () => {
  const refused = async (attempt: Promise<unknown>, reason: string) => {
    await expect(attempt).rejects.toThrow(reason);
    expect(lookOf(VESPER)).toBeUndefined();
  };

  it("is a look asked for in no message of theirs", async () => {
    const { client } = server();
    const forged = askedBy(YAMZ, { ...log, sourceMessageId: say(MARIN, 1) });
    await refused(changeLook(client, forged), "is gone");
    const none = askedBy(YAMZ, { ...log, sourceMessageId: null });
    await refused(changeLook(client, none), "asks Lupos for it in a message");
    expect(kept("PersonLookChanges").documents).toEqual([]);
  });

  it("is a change where not everyone can read", async () => {
    await refused(
      tell(YAMZ, log, 1, server({ isPublic: false })),
      "only change in public channels",
    );
  });

  it("is a slur, a mocking look, and anything he couldn't check", async () => {
    await refused(tell(YAMZ, { ...log, look: "a slurword" }), "won't post");
    askAboutLooks.mockResolvedValue({ problem: "mockery" });
    await refused(tell(YAMZ, log), "mocks who somebody is");
    askAboutLooks.mockResolvedValue({ problem: "looks fine to me" });
    await refused(tell(YAMZ, log), "couldn't check it");
    askAboutLooks.mockRejectedValue(new Error("timeout"));
    await refused(tell(YAMZ, log), "couldn't check it");
  });

  it("is a look that is locked, or switched off", async () => {
    await manage(VESPER, { userId: VESPER, action: "lock" });
    await expect(tell(YAMZ, log)).rejects.toThrow("locked by them");
    await expect(tell(VESPER, log, 2)).resolves.toBeDefined();
    await manage(VESPER, { userId: VESPER, action: "turn_off" }, 3);
    await expect(tell(VESPER, log, 4)).rejects.toThrow("switched off");
    expect(lookOf(VESPER)).toMatchObject({ traits: [], off: "subject" });
  });
});

describe("taking it back", () => {
  it("bars a struck idea, for anyone but the person", async () => {
    await tell(YAMZ, log);
    await manage(VESPER, { userId: VESPER, action: "strike", trait: "log" });
    expect(await lineFor(VESPER)).toBe(
      "-# look struck, it won't come back: Vesper, log",
    );
    askAboutLooks.mockResolvedValue({ problem: "none", repeats: 1 });
    await expect(
      tell(YAMZ, { ...log, look: "a timber plank" }, 2),
    ).rejects.toThrow("they struck that idea");
    await tell(VESPER, { ...log, look: "a timber plank" }, 2);
    expect(lookOf(VESPER)).toMatchObject({
      blocked: [],
      traits: [{ text: "a timber plank" }],
    });
  });

  it("is the person's or a moderator's to do, not anyone's", async () => {
    await tell(YAMZ, log);
    for (const action of ["clear", "turn_off", "strike"]) {
      await expect(
        manage(YAMZ, { userId: VESPER, action, trait: "log" }, 2),
      ).rejects.toThrow("only they or a moderator");
    }
    await expect(
      manage(MOD, { userId: VESPER, action: "lock" }),
    ).rejects.toThrow("only they can do that");
    await manage(MOD, { userId: VESPER, action: "clear" }, 2);
    expect(lookOf(VESPER)?.traits).toEqual([]);
  });

  it("leaves no words of an erased look behind", async () => {
    await tell(YAMZ, log);
    kept("PersonLookObservations").documents.push({
      guildId: lookOf(VESPER)?.guildId,
      aboutUserId: VESPER,
      remark: "looks like a log",
    });
    await manage(VESPER, { userId: VESPER, action: "under_18" });
    expect(JSON.stringify(kept("PersonLookChanges").documents)).not.toContain(
      "wooden log",
    );
    expect(kept("PersonLookObservations").documents).toEqual([]);
    await expect(
      manage(VESPER, { userId: VESPER, action: "turn_on" }, 2),
    ).rejects.toThrow("only a moderator");
  });
});

describe("asking what he keeps", () => {
  it("answers anyone, and tells only its owner of the photo", async () => {
    keepLook(VESPER, {
      traits: [trait(), trait({ part: "face", origin: "lupos", by: null })],
      photo: {
        data: "aGk=",
        mimeType: "image/jpeg",
        messageId: "1",
        givenAt: new Date(NOW),
      },
    });
    const view = { userId: VESPER, action: "view" };
    await expect(manage(YAMZ, view)).resolves.toEqual({
      member: "Vesper",
      look: [
        { part: "hair", look: "a green mohawk", effect: "adds", setBy: "Yamz" },
        {
          part: "face",
          look: "a green mohawk",
          effect: "adds",
          setBy: "you noticed it in chat",
        },
      ],
    });
    await expect(manage(VESPER, view)).resolves.toMatchObject({
      hasPhoto: true,
    });
    expect(await lineFor(YAMZ)).toBeNull();
  });
});
