// Telling Lupos how somebody looks, and taking it back: who may, what is
// kept, and the line that says so.

import {
  askAboutLooks,
  askedBy,
  DAY,
  deleteMessages,
  keepLook,
  kept,
  lookOf,
  MARIN,
  MOD,
  NOW,
  say,
  server,
  startTurn,
  trait,
  VESPER,
  YAMZ,
} from "./support/lookScene.ts";

import DiscordState from "#root/services/discord/DiscordState.ts";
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
) => {
  startTurn(by, number);
  return changeLook(client, askedBy(by, what, number));
};

const manage = (by: string, what: Record<string, unknown>, number = 1) => {
  startTurn(by, number);
  return manageLook(server().client, askedBy(by, what, number));
};

const texts = () => lookOf(VESPER)?.traits.map(({ text }) => text) ?? [];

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

  it("counts nothing it refused toward either limit", async () => {
    askAboutLooks.mockResolvedValue({ problem: "mockery" });
    for (let number = 1; number <= 8; number++) {
      await expect(tell(YAMZ, log, number)).rejects.toThrow("mocks");
    }
    for (let times = 0; times < 11; times++) {
      await expect(tell(YAMZ, log)).rejects.toThrow("mocks");
    }
    askAboutLooks.mockResolvedValue({ problem: "none" });
    for (let times = 0; times < 10; times++) await tell(YAMZ, log);
    await expect(tell(YAMZ, log)).rejects.toThrow("10 changes a message");
  });

  it("takes an extra told twice for one, and strikes it whole", async () => {
    await tell(VESPER, { userId: VESPER, part: "extras", look: "a hat" });
    await tell(YAMZ, { userId: VESPER, part: "extras", look: "A Hat; a cat" });
    expect(texts()).toEqual(["a hat", "a cat"]);
    keepLook(MARIN, {
      traits: [
        trait({ part: "extras", text: "a hat", held: true }),
        trait({ part: "extras", text: "A hat" }),
      ],
    });
    await manage(MARIN, { userId: MARIN, action: "strike", trait: "a hat" });
    expect(lookOf(MARIN)).toMatchObject({ traits: [], blocked: ["a hat"] });
  });

  it("belongs to the follow-up it was told in", async () => {
    startTurn(YAMZ, 1, "lupos, hi", [
      { id: "71", content: "vesper is a wooden log" },
      { id: "72", content: "thanks" },
    ]);
    await changeLook(server().client, askedBy(YAMZ, log));
    expect(lookOf(VESPER)?.traits[0].sources).toMatchObject([
      { messageId: "71" },
    ]);
    await deleteMessages("72", say(YAMZ, 1));
    expect(texts()).toEqual(["a wooden log"]);
    await deleteMessages("71");
    expect(texts()).toEqual([]);
  });

  it("belongs to every message it was put together from", async () => {
    const hat = {
      userId: VESPER,
      part: "extras",
      look: "a tall blue wizard hat",
    };
    const told = async (then: string) => {
      startTurn(YAMZ, 1, "give vesper a tall wizard hat", [
        { id: "71", content: then },
        { id: "72", content: "thanks" },
      ]);
      await changeLook(server().client, askedBy(YAMZ, hat));
      return lookOf(VESPER)?.traits[0].sources.map(
        ({ messageId }) => messageId,
      );
    };
    expect(await told("make it blue")).toEqual([say(YAMZ, 1), "71"]);
    await deleteMessages("72");
    expect(texts()).toEqual(["a tall blue wizard hat"]);
    await deleteMessages("71");
    expect(texts()).toEqual([]);
    DiscordState.cancelledMessageIds.clear();
    // Whose word "blue" was is not known.
    expect(await told("the colour of the sky")).toEqual([
      say(YAMZ, 1),
      "71",
      "72",
    ]);
  });

  it("keeps each extra by the message that said it", async () => {
    const both = () => {
      startTurn(YAMZ, 1, "give vesper a red hat", [
        { id: "71", content: "and a golden cane" },
      ]);
      const look = "a red hat; a golden cane";
      const what = { userId: VESPER, part: "extras", look };
      return changeLook(server().client, askedBy(YAMZ, what));
    };
    await both();
    await deleteMessages("71");
    expect(texts()).toEqual(["a red hat"]);
    await deleteMessages(say(YAMZ, 1));
    expect(texts()).toEqual([]);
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
    expect(JSON.stringify(kept("PersonLookChanges").documents)).not.toMatch(
      /slurword|wooden log/,
    );
  });

  it("is a look whose check left out the struck ideas", async () => {
    keepLook(VESPER, { blocked: ["a goblin"] });
    await expect(tell(YAMZ, log)).rejects.toThrow("couldn't check it");
    askAboutLooks.mockResolvedValue({ problem: "none", repeats: null });
    await expect(tell(YAMZ, { ...log, look: "A Goblin" }, 2)).rejects.toThrow(
      "they struck that idea",
    );
    await expect(tell(YAMZ, log, 3)).resolves.toBeDefined();
  });

  it("is a change that comes after his answer", async () => {
    await expect(tell(YAMZ, log)).resolves.toBeDefined();
    await lineFor(YAMZ);
    await expect(
      changeLook(
        server().client,
        askedBy(YAMZ, { ...log, look: "a wet sock" }),
      ),
    ).rejects.toThrow("after his answer");
    expect(texts()).toEqual(["a wooden log"]);
  });

  it("is a change an erasure or a strike overtook", async () => {
    keepLook(VESPER, { traits: [trait({ part: "body", text: "a sock" })] });
    for (const [action, reason] of [
      ["strike", "struck something meanwhile"],
      ["clear", "erased meanwhile"],
    ]) {
      let checked = (_answer: unknown) => {};
      askAboutLooks.mockReturnValueOnce(
        new Promise((resolve) => (checked = resolve)),
      );
      const telling = expect(tell(YAMZ, log)).rejects.toThrow(reason);
      await vi.waitFor(() => expect(askAboutLooks).toHaveBeenCalled());
      vi.setSystemTime(Date.now() + 1000);
      await manage(VESPER, { userId: VESPER, action, trait: "a sock" });
      checked({ problem: "none", repeats: null });
      await telling;
      askAboutLooks.mockClear();
      expect(texts()).toEqual([]);
    }
  });

  it("is a look whose message is deleted while he checks it", async () => {
    askAboutLooks.mockImplementationOnce(async () => {
      await deleteMessages(say(MARIN, 5));
      return { problem: "none", repeats: null };
    });
    await expect(tell(MARIN, log, 5)).rejects.toThrow("was deleted");
    expect(lookOf(VESPER)).toBeUndefined();
  });

  it.each(["before he keeps it", "while he checks it"])(
    "is a look whose follow-up is deleted %s",
    async (when) => {
      const followUps = [{ id: "81", content: "vesper is a wooden log" }];
      startTurn(YAMZ, 1, "lupos, hi", followUps);
      const checked = async () => {
        followUps.push({ id: "82", content: "a wooden log, i said" });
        await deleteMessages("81");
        return { problem: "none", repeats: null };
      };
      if (when.startsWith("before")) await deleteMessages("81");
      else askAboutLooks.mockImplementationOnce(checked);
      const telling = changeLook(server().client, askedBy(YAMZ, log));
      await expect(telling).rejects.toThrow("was deleted");
      expect(lookOf(VESPER)).toBeUndefined();
    },
  );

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
        channelId: "6",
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

  it("answers only who can read where it is asked", async () => {
    const { client, channel } = server();
    channel.grants[MARIN] = [];
    const view = askedBy(MARIN, { userId: VESPER, action: "view" });
    await expect(manageLook(client, view)).rejects.toThrow("can't");
  });
});
