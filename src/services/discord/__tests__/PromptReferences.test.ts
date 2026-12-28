// The pictures sent with a turn: whose avatars a drawing needs (tagged,
// named, a group, the author, Lupos himself), in what order they ride, and
// the in-world rules of the ones being edited.

import "./support/replyTurnScene.ts";
import {
  alice,
  ALICE_ID,
  avatarOf,
  bob,
  BOB_ID,
  bot,
  carol,
  CAROL_ID,
  collectionOf,
  dave,
  DAVE_ID,
  memberOf,
  person,
  picturesSent,
  platformContext,
  said,
  section,
  sent,
  TRIGGER_ID,
  trigger,
  turn,
} from "./support/replyTurnScene.ts";
import { Collection } from "discord.js";

const DiscordUtilityService = (
  await import("#root/services/DiscordUtilityService.ts")
).default;
const { buildAndGenerateReply } = await import("../PromptBuilder.ts");

const { sha256Of } = await import("../ImageRules.ts");

const PICTURE = "https://cdn.discordapp.com/attachments/1/2/a.png";
const picture = () => ({
  attachments: new Collection([
    ["0", { url: PICTURE, name: "a.png", contentType: "image/png" }],
  ]),
});

/** Alice's message, posted by the member she is. */
const asked = (content: string, extra: object = {}) =>
  trigger(content, { member: memberOf(alice), ...extra });

const mentionedIds = (input: unknown, kind: "member" | "user") => [
  ...(input as Record<string, Map<string, object>>)[
    `${kind}MentionsCollection`
  ].keys(),
];

describe("people named without a tag", () => {
  it("are found among the conversation's members and users and the server's", async () => {
    const message = asked("draw bobby, carol and dave playing cards");
    const robot = person("800000000000000005", "cards", { bot: true });
    message.guild.members.cache = collectionOf(
      memberOf(dave),
      memberOf(bob),
      memberOf(robot),
      memberOf(person("800000000000000006", "eve")),
    );
    const input = turn(message, {
      participantsMembersCollection: collectionOf(memberOf(bob)),
      participantsUsersCollection: collectionOf(bob, carol),
    });
    vi.mocked(
      DiscordUtilityService.retrieveMemberFromGuildById,
    ).mockImplementation(
      async (_guild, id) => (id === DAVE_ID ? memberOf(dave) : null) as never,
    );
    await buildAndGenerateReply(input);
    expect(picturesSent()).toEqual([bob, carol, dave].map(avatarOf));
    expect(mentionedIds(input, "member")).toEqual([BOB_ID, DAVE_ID]);
    expect(mentionedIds(input, "user")).toEqual([CAROL_ID]);
    expect(section("Mentioned members in this server (2)")).toHaveLength(3);
    expect(section("Mentioned users not in this server (1)")).toHaveLength(2);
    expect(console.log).toHaveBeenCalledWith(
      `🏷️ [DiscordService] Detected 3 untagged user(s) in draw request: ${BOB_ID}, ${CAROL_ID}, ${DAVE_ID}`,
    );
  });

  it("are not the author, nor anyone tagged, nor part of a longer word", async () => {
    await buildAndGenerateReply(
      turn(asked("draw alice, bobby and a carolina reaper"), {
        memberMentionsCollection: collectionOf(memberOf(bob)),
        participantsMembersCollection: collectionOf(
          memberOf(alice),
          memberOf(bob),
          memberOf(carol),
        ),
      }),
    );
    expect(picturesSent()).toEqual([]);
  });

  it("are looked for only when a drawing is asked for", async () => {
    const input = turn(asked("bobby is here with everyone"), {
      participantsMembersCollection: collectionOf(memberOf(bob)),
    });
    await buildAndGenerateReply(input);
    expect(picturesSent()).toEqual([]);
    expect(mentionedIds(input, "member")).toEqual([]);
  });
});

describe("a group", () => {
  const chatter = [carol, bob, bob, bot, bot, bot, dave, dave, dave].map(
    (author, index) => said(`${index}`, author, "hey"),
  );
  const everybody = {
    participantsMembersCollection: collectionOf(
      ...[alice, bob, carol, dave].map((user) => memberOf(user)),
    ),
  };

  it("is whoever talks most, with the author among them", async () => {
    await buildAndGenerateReply(
      turn(asked("draw the top 2 people here"), {
        before: chatter,
        ...everybody,
      }),
    );
    expect(picturesSent()).toEqual([alice, dave].map(avatarOf));
  });

  it("is everyone but Lupos, most talkative first", async () => {
    await buildAndGenerateReply(
      turn(asked("draw everyone"), { before: chatter, ...everybody }),
    );
    expect(picturesSent()).toEqual([dave, bob, carol, alice].map(avatarOf));
  });

  it("is ten people at most", async () => {
    const crowd = Array.from({ length: 14 }, (_, index) =>
      person(`81${index}`, `someone${index}`),
    );
    await buildAndGenerateReply(
      turn(asked("draw everyone"), {
        before: crowd.map((user, index) => said(`${index}`, user, "hey")),
        participantsMembersCollection: collectionOf(
          ...crowd.map((user) => memberOf(user)),
        ),
      }),
    );
    expect(picturesSent()).toEqual([alice, ...crowd.slice(0, 9)].map(avatarOf));
  });

  it("asks the server for those the conversation doesn't know", async () => {
    const lookUp = vi.mocked(DiscordUtilityService.retrieveMemberFromGuildById);
    lookUp.mockResolvedValueOnce(memberOf(bob) as never);
    const input = turn(asked("draw everyone"), {
      before: [said("1", carol, "1"), said("2", bob, "2")],
      participantsMembersCollection: collectionOf(memberOf(alice)),
      participantsUsersCollection: collectionOf(carol),
    });
    await buildAndGenerateReply(input);
    // Bob to be mentioned, then each of them for the avatar they have here.
    expect(lookUp.mock.calls.map(([, id]) => id)).toEqual([
      BOB_ID,
      CAROL_ID,
      BOB_ID,
    ]);
    expect(mentionedIds(input, "user")).toEqual([CAROL_ID]);
    expect(mentionedIds(input, "member")).toEqual([BOB_ID, ALICE_ID]);
    expect(picturesSent()).toEqual([carol, alice].map(avatarOf));
  });

  it("goes on without someone the server can't find", async () => {
    vi.mocked(
      DiscordUtilityService.retrieveMemberFromGuildById,
    ).mockRejectedValueOnce(new Error("gone"));
    const input = turn(asked("draw everyone"), {
      before: [said("1", bob, "1")],
      participantsMembersCollection: collectionOf(memberOf(alice)),
    });
    await buildAndGenerateReply(input);
    expect(console.warn).toHaveBeenCalledWith(
      `👥 [DiscordService] Could not fetch member ${BOB_ID} from guild`,
    );
    expect(mentionedIds(input, "member")).toEqual([ALICE_ID]);
    expect(picturesSent()).toEqual([avatarOf(alice)]);
  });
});

describe("the author", () => {
  const drawing = said("1", bot, "here you go", picture());
  const embedded = said("1", bot, "here you go", {
    embeds: [{ thumbnail: { url: PICTURE } }],
  });
  const replyTo = (content: string) =>
    asked(content, { reference: { messageId: "1" } });

  it("is drawn when the drawing is of them", async () => {
    await buildAndGenerateReply(turn(asked("draw me as a pirate")));
    expect(picturesSent()).toEqual([avatarOf(alice)]);
    expect(platformContext()).not.toHaveProperty("imageContext");
    expect(
      DiscordUtilityService.retrieveMemberFromGuildById,
    ).not.toHaveBeenCalled();
    expect(sent().messages.at(-2).content).toContain(
      `1. name-${ALICE_ID}'s avatar/profile picture`,
    );
  });

  it.each([
    ["attached", drawing],
    ["embedded", embedded],
  ])("is not the subject of an edit of his own %s picture", async (_, his) => {
    await buildAndGenerateReply(
      turn(replyTo("make me a bigger version"), { before: [his] }),
    );
    expect(picturesSent()).toEqual([PICTURE]);
  });

  it("joins his picture when they ask to be added to it", async () => {
    await buildAndGenerateReply(
      turn(replyTo("add me to this"), { before: [drawing] }),
    );
    expect(picturesSent()).toEqual([PICTURE, avatarOf(alice)]);
    expect(platformContext().imageContext).toBe(
      `\n<attached-reference-images>\n\n1. THE IMAGE BEING DISCUSSED (from the replied-to message, posted by you)\n   URL: ${PICTURE}\n\n</attached-reference-images>`,
    );
  });

  it("is not added to someone else's picture by the same words", async () => {
    const before = [said("1", bob, "my cat", picture())];
    await buildAndGenerateReply(turn(replyTo("squeeze me in"), { before }));
    expect(picturesSent()).toEqual([PICTURE]);
  });
});

describe("Lupos himself", () => {
  it("is drawn from his one canonical picture, listed last", async () => {
    await buildAndGenerateReply(
      turn(asked("draw yourself with bobby"), {
        participantsMembersCollection: collectionOf(memberOf(bob)),
      }),
    );
    expect(picturesSent()).toEqual([
      avatarOf(bob),
      expect.stringMatching(/^data:image\/png;base64,iVBOR/),
    ]);
    expect(sent().messages.at(-2).content).toContain(
      "2. Lupos's canonical appearance (reference — keep him consistent)",
    );
  });

  it("needs no drawing word: a selfie will do", async () => {
    await buildAndGenerateReply(turn(asked("take a selfie")));
    expect(picturesSent()).toEqual([expect.stringMatching(/^data:image/)]);
  });

  it("is not added when the reply is about a picture he posted", async () => {
    await buildAndGenerateReply(
      turn(asked("draw yourself", { reference: { messageId: "1" } }), {
        before: [said("1", bot, "here", picture())],
      }),
    );
    expect(picturesSent()).toEqual([PICTURE]);
  });
});

describe("whoever wrote the message being replied to", () => {
  const theirs = said("1", bob, "I am the king of soup");
  const reply = (content: string, before = [theirs], extra: object = {}) =>
    turn(asked(content, { reference: { messageId: "1" }, ...extra }), {
      before,
      participantsMembersCollection: collectionOf(memberOf(bob)),
    });

  it.each(["draw this", "draw this guy", `draw <@${BOB_ID}> as a king`])(
    "is drawn when the drawing is of them: %s",
    async (words) => {
      await buildAndGenerateReply(reply(words));
      expect(picturesSent()).toEqual([avatarOf(bob)]);
      expect(sent().agentContext).toMatchObject({ castUserIds: [BOB_ID] });
    },
  );

  it("is not when it is of their picture, or of somebody else", async () => {
    await buildAndGenerateReply(
      reply("draw this", [said("1", bob, "my cat", picture())]),
    );
    expect(picturesSent()).toEqual([PICTURE]);
    expect(sent().agentContext).not.toHaveProperty("castUserIds");
  });

  it("is not when the drawing has nothing to do with them", async () => {
    await buildAndGenerateReply(reply("draw a castle"));
    expect(picturesSent()).toEqual([]);
    expect(sent().agentContext).not.toHaveProperty("castUserIds");
  });

  it.each([
    ["hugs", []],
    ["and I hug", [BOB_ID]],
  ])("gives way to the people it tags: %s", async (words, author) => {
    const about = said("1", bob, `<@${CAROL_ID}> ${words} <@${DAVE_ID}>`, {
      mentions: { users: collectionOf(carol, dave) },
    });
    await buildAndGenerateReply(reply("draw this", [about]));
    expect(sent().agentContext.castUserIds).toEqual([
      CAROL_ID,
      DAVE_ID,
      ...author,
    ]);
  });
});

describe("the message a look may be changed by", () => {
  it("is the one that asked him", async () => {
    await buildAndGenerateReply(turn(asked("bobby is a log from now on")));
    expect(sent().agentContext).toMatchObject({ sourceMessageId: TRIGGER_ID });
  });

  it("is none when nobody asked, or nobody posted it", async () => {
    await buildAndGenerateReply(
      turn(asked("bobby is a log"), { replyMode: "ambient" }),
    );
    expect(sent().agentContext).not.toHaveProperty("sourceMessageId");
  });
});

describe("the order of the pictures", () => {
  it("is the message's own, the tagged, the named, then the emojis", async () => {
    const EMOJI_ID = "111111111111111111";
    const message = asked(
      `draw me and carol like this <:pog:${EMOJI_ID}>`,
      picture(),
    );
    message.mentions.users = collectionOf<{ id: string }>(bot, bob, dave);
    message.reference = { messageId: "1" };
    await buildAndGenerateReply(
      turn(message, {
        before: [said("1", dave, "words")],
        memberMentionsCollection: collectionOf(memberOf(bob), memberOf(dave)),
        participantsUsersCollection: collectionOf(carol),
      }),
    );
    // Dave is tagged only because he is replied to.
    expect(picturesSent()).toEqual([
      PICTURE,
      avatarOf(bob),
      avatarOf(carol),
      avatarOf(alice),
      `https://cdn.discordapp.com/emojis/${EMOJI_ID}.png`,
    ]);
    const { content } = sent().messages.at(-2);
    expect(content.match(/^\d\. .*$/gm)).toEqual([
      "1. Attached image from message",
      `2. name-${BOB_ID}'s avatar/profile picture`,
      `3. name-${CAROL_ID}'s avatar/profile picture`,
      `4. name-${ALICE_ID}'s avatar/profile picture`,
      "5. Emoji: pog",
    ]);
  });
});

describe("the rules of the pictures being edited", () => {
  const mongoWith = (find: () => object[]) => ({
    db: () => ({
      collection: () => ({
        findOne: async () => null,
        find: () => ({ toArray: async () => find() }),
      }),
    }),
  });
  const edit = (localMongo: object) =>
    turn(asked("make it bigger", { reference: { messageId: "1" } }), {
      before: [said("1", bot, "here", picture())],
      localMongo,
    });

  it("go with the turn, and its picture names whose they were", async () => {
    const rules = { creatorUserId: null, subjects: [{ name: "hat" }] };
    const reply = await buildAndGenerateReply(
      edit(mongoWith(() => [{ messageId: "1", rules }])),
    );
    expect(sent().agentContext).toMatchObject({
      imageRules: { mode: "edit", sourceMessageIds: ["1"] },
    });
    expect(reply.imageRuleParentIds).toEqual(["1"]);
  });

  it("go with who was drawn, when the edit asks for nobody", async () => {
    const rules = { creatorUserId: null, subjects: [] };
    await buildAndGenerateReply(
      edit(mongoWith(() => [{ messageId: "1", userIds: [BOB_ID], rules }])),
    );
    expect(sent().agentContext).toMatchObject({ drawnUserIds: [BOB_ID] });
    expect(sent().agentContext).not.toHaveProperty("castUserIds");
  });

  it("know a drawing of his somebody posted anew, when it is replied to", async () => {
    vi.stubGlobal("fetch", async () => new Response("a drawing"));
    onTestFinished(() => vi.unstubAllGlobals());
    const sha256 = sha256Of(Buffer.from("a drawing"));
    const collection = (name: string) => ({
      findOne: async () => null,
      find: (query: object) => ({
        toArray: async () =>
          name === "DrawingCasts" && JSON.stringify(query).includes(sha256)
            ? [{ messageId: "0", userIds: [BOB_ID] }]
            : [],
      }),
    });
    await buildAndGenerateReply(
      turn(asked("make it bigger", { reference: { messageId: "1" } }), {
        before: [said("1", carol, "look", picture())],
        localMongo: { db: () => ({ collection }) },
      }),
    );
    expect(sent().agentContext).toMatchObject({ drawnUserIds: [BOB_ID] });
  });

  it("are left out when they can't be read", async () => {
    const reply = await buildAndGenerateReply(
      edit(
        mongoWith(() => {
          throw new Error("mongo down");
        }),
      ),
    );
    expect(console.warn).toHaveBeenCalledWith(
      "⚠️ [PromptBuilder] Image rules lookup failed: mongo down",
    );
    expect(reply).toMatchObject({
      generatedText: "ok",
      imageRuleParentIds: [],
    });
    expect(sent().messages.at(-1).content).toContain(TRIGGER_ID);
  });
});
