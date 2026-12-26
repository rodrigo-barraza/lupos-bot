// The text of a turn's request: the description of the server, the channel
// and the people, the emoji list, the server's own lore, and who is in the
// conversation, as Prism is sent them.

import "./support/replyTurnScene.ts";
import {
  alice,
  ALICE_ID,
  bob,
  BOB_ID,
  BOT_ID,
  bot,
  carol,
  CAROL_ID,
  CHANNEL_ID,
  collectionOf,
  dave,
  DAVE_ID,
  GUILD_ID,
  memberOf,
  NOW,
  person,
  platformContext,
  said,
  section,
  sent,
  TRIGGER_ID,
  trigger,
  turn,
} from "./support/replyTurnScene.ts";
import { Collection, GatewayIntentBits } from "discord.js";

const config = (await import("#root/config.ts")).default;
const { ClockCrewConstants, MessageConstant } =
  await import("#root/constants.ts");
const { buildAndGenerateReply } = await import("../PromptBuilder.ts");

const settings = { ...config };
afterEach(() => {
  Object.assign(config, settings);
});

describe("the description", () => {
  it("names him, the server and the channel, then the people and the emojis", async () => {
    const gone = person("800000000000000009", "gone");
    const HOUR = 60 * 60 * 1000;
    const message = trigger("hello there");
    Object.assign(message.guild as object, { description: "wolves only" });
    Object.assign(message.channel as object, { topic: "anything" });
    await buildAndGenerateReply(
      turn(message, {
        before: [
          said("1", bob, "yo", { createdTimestamp: NOW - 2 * HOUR }),
          said("2", bob, "yo again"),
        ],
        memberMentionsCollection: collectionOf(memberOf(alice), memberOf(bob)),
        userMentionsCollection: collectionOf(gone),
        participantsCollection: new Collection<string, object>([
          [BOB_ID, memberOf(bob)],
          [gone.id, gone],
          [CAROL_ID, { user: { id: CAROL_ID } }],
          [DAVE_ID, { id: DAVE_ID }],
          ["none", {}],
          [ALICE_ID, alice],
        ]),
        participantsMembersCollection: collectionOf(
          memberOf(bob, { nickname: "Bobster" }),
          memberOf(carol),
        ),
        participantsUsersCollection: collectionOf({ ...bob, bot: true }, dave),
        messagesEmojisCollection: new Collection<string, object>([
          ["<:pog:1>", { caption: "pog face" }],
          ["<a:dance:2>", {}],
        ]),
      }),
    );
    expect(platformContext().description.split("\n")).toEqual([
      "# Discord client information",
      `- Your name: Lupos • <@${BOT_ID}>`,
      `- Your discord user ID tag: <@${BOT_ID}>`,
      `- To mention, tag or reply to someone, you do it by mentioning their Discord user ID tag. For example, to mention me, you would type <@${BOT_ID}>.`,
      "",
      "# Discord server information",
      "- You are in the discord server called: The Den.",
      "- The server description is: wolves only",
      "- This server has 12 members, 4 channels, and 3 nitro boosts.",
      "",
      "# Discord channel information",
      "- You are in the channel called: general-chat",
      "- The channel topic is: anything.",
      "",
      `# About me: alice • <@${ALICE_ID}>`,
      "- PRIMARY TARGET: You're replying to me only (aware of others but ignore them)",
      "- Total from the last 3 messages: 1 messages",
      `- Discord user ID tag (use this to mention/tag them): <@${ALICE_ID}>`,
      "- Username: alice",
      "- Account creation date: January 01, 2020 at 12:00:00 PM (6 years ago)",
      "- They have left the server and are no longer in the chat because they ran away.",
      "",
      "# Mentioned members in this server (1)",
      `- <@${BOB_ID}> Bobster • bobby • <@${BOB_ID}> — 2 of the last 3 messages, last one 1 hour ago — bot`,
      "",
      "# Mentioned users not in this server (1)",
      `- <@${gone.id}> gone • <@${gone.id}>`,
      "",
      "# Secondary participants (2)",
      "You are aware of other participants in this conversation, but you are only replying to me.",
      `- <@${CAROL_ID}> carol • <@${CAROL_ID}>`,
      `- <@${DAVE_ID}> dave • <@${DAVE_ID}>`,
      "",
      "# A list of custom emoji names and their descriptions in this conversation (2)",
      "To use these emojis, type them exactly as listed. Good examples: <a:emoji_name:1065508812565528596> (animated), <:emoji_name:1065508812565528596>. Bad example: :emoji_name:",
      "- <:pog:1>: pog face",
      "- <a:dance:2>",
    ]);
  });

  it("describes the member when the conversation knows them as one", async () => {
    const member = memberOf(alice, {
      nickname: "Al",
      permissionsIn: () => ({ has: () => true }),
      roles: { cache: new Collection() },
    });
    await buildAndGenerateReply(
      turn(trigger("hello"), {
        participantsCollection: collectionOf(member),
        participantsMembersCollection: collectionOf(member),
        participantsUsersCollection: collectionOf(alice),
      }),
    );
    expect(section("About me")).toContain("- Nickname: Al");
    // One participant is only the author: there is nobody else to list.
    expect(section("Secondary participants")).toBeUndefined();
  });

  it("leaves out the server, the people and the emojis when there are none", async () => {
    await buildAndGenerateReply(
      turn(
        trigger("hello", {
          guild: null,
          guildId: null,
          channelId: null,
          channel: { id: CHANNEL_ID },
        }),
        { memberMentionsCollection: collectionOf(memberOf(alice)) },
      ),
    );
    expect(
      platformContext()
        .description.split("\n")
        .filter((line) => line.startsWith("#")),
    ).toEqual([
      "# Discord client information",
      "# Discord channel information",
    ]);
    expect(platformContext()).toEqual({ description: expect.any(String) });
    expect(sent().agentContext).toMatchObject({
      guildId: null,
      channelId: null,
      participantUserIds: null,
    });
    expect(sent()).not.toHaveProperty("promptCacheKey");
  });
});

describe("the ids", () => {
  const profileLine = (fields: string) =>
    `- Participant context above is intentionally slim. For anyone's full profile (${fields}roles, permissions, join/boost dates, voice state, timeout status) call get_discord_user_profile with this Guild ID and their numeric user ID (the digits inside their <@...> tag).`;

  it("are the server's and the channel's, with what a profile holds", async () => {
    await buildAndGenerateReply(turn(trigger("hello")));
    expect(platformContext().ids.split("\n")).toEqual([
      "# Discord IDs",
      `- Guild ID: ${GUILD_ID}`,
      `- Channel ID: ${CHANNEL_ID}`,
      profileLine("presence, activities, "),
    ]);
    expect(sent().promptCacheKey).toBe(`lupos:${CHANNEL_ID}`);
  });

  it("leave presence out when he can't see it", async () => {
    const { IntentsBitField } = await import("discord.js");
    const intents = new IntentsBitField(GatewayIntentBits.Guilds);
    const client = { user: bot, options: { intents } };
    await buildAndGenerateReply(
      turn(trigger("hello", { client, channelId: null })),
    );
    expect(platformContext().ids.split("\n")).toEqual([
      "# Discord IDs",
      `- Guild ID: ${GUILD_ID}`,
      profileLine(""),
    ]);
  });
});

describe("the people Prism recalls memories of", () => {
  it("are the author, the mentioned, the participants and the session's, once each", async () => {
    await buildAndGenerateReply(
      turn(trigger("hello"), {
        memberMentionsCollection: collectionOf(memberOf(bob), memberOf(alice)),
        userMentionsCollection: collectionOf(carol, bob),
        participantsCollection: new Collection<string, object>([
          [BOB_ID, { user: bob }],
          [DAVE_ID, dave],
          ["none", {}],
        ]),
        session: {
          channelId: CHANNEL_ID,
          piggyback: false,
          representedMessageIds: [TRIGGER_ID],
          cumulativeParticipantUserIds: [DAVE_ID, "7"],
        },
      }),
    );
    expect(sent().agentContext).toMatchObject({
      platform: "discord",
      guildId: GUILD_ID,
      channelId: CHANNEL_ID,
      requesterUserId: ALICE_ID,
      participantUserIds: [ALICE_ID, BOB_ID, CAROL_ID, DAVE_ID, "7"],
      imageRules: { mode: "create", creatorWords: "hello" },
    });
  });
});

describe("the server's own lore", () => {
  const vesper = MessageConstant.customContextWhitemane.find(
    ({ title }: { title: string }) => title === "Vesper",
  )!;
  const kvz = MessageConstant.customContextWhitemane.find(
    ({ title }: { title: string }) => title === "Kvz",
  )!;
  const block = ({ title, keywords, description }: typeof vesper) =>
    `\n\n# ${title}\n- Keywords: ${keywords}\n- Description: ${description}`;

  it("is told where a word or a name in the history calls for it", async () => {
    config.GUILD_ID_PRIMARY = GUILD_ID;
    await buildAndGenerateReply(
      turn(trigger("my DENTIST says hi"), {
        before: [
          said("1", { ...carol, globalName: "Vesper" }, "teethed"),
          said("2", carol, "vesper again"),
        ],
      }),
    );
    expect(platformContext().serverContext).toBe(
      `\n\n# Relevant information for this conversation${block(vesper)}${block(kvz)}`,
    );
  });

  it("is told in the testing server too, and nowhere else", async () => {
    await buildAndGenerateReply(turn(trigger("vesper")));
    expect(platformContext()).not.toHaveProperty("serverContext");
    config.GUILD_ID_TESTING = GUILD_ID;
    const PrismService = (await import("#root/services/PrismService.ts"))
      .default;
    vi.mocked(PrismService.generateAgentResponse).mockClear();
    await buildAndGenerateReply(turn(trigger("vesper")));
    expect(platformContext().serverContext).toContain(block(vesper));
  });
});

describe("the list of clocks", () => {
  it("is sent in the Clock Crew's server", async () => {
    config.GUILD_ID_CLOCK_CREW = GUILD_ID;
    await buildAndGenerateReply(turn(trigger("hello")));
    const { clockCrewContext } = sent().agentContext as {
      clockCrewContext: string;
    };
    expect(clockCrewContext).toMatch(
      /^\n# List of Clocks\n- AbbaZabaClock\n {2}- Description: Supreme King Vol 9: Mayor Edition\n- AbizagaClock/,
    );
    const clocks = [
      ...ClockCrewConstants.clocks_without_profiles,
      ...ClockCrewConstants.clocks_with_profiles,
    ];
    expect(clockCrewContext.match(/^- /gm)).toHaveLength(clocks.length);
    expect(clockCrewContext.match(/^ {2}- Description: /gm)).toHaveLength(
      clocks.filter(({ description }) => description).length,
    );
  });

  it("is sent nowhere else", async () => {
    await buildAndGenerateReply(turn(trigger("hello")));
    expect(sent().agentContext).not.toHaveProperty("clockCrewContext");
  });
});

describe("the request", () => {
  it.each([
    ["GOOGLE", "GOOGLE_LANGUAGE_MODEL_FAST"],
    ["OPENAI", "FAST_LANGUAGE_MODEL_OPENAI"],
    ["LOCAL", "FAST_LANGUAGE_MODEL_LOCAL"],
    ["ANTHROPIC", "ANTHROPIC_LANGUAGE_MODEL_FAST"],
  ] as const)("asks %s for its fast model", async (type, key) => {
    Object.assign(config, {
      LANGUAGE_MODEL_TYPE: type,
      GOOGLE_LANGUAGE_MODEL_FAST: "google-fast",
      FAST_LANGUAGE_MODEL_OPENAI: "openai-fast",
      FAST_LANGUAGE_MODEL_LOCAL: "local-fast",
      ANTHROPIC_LANGUAGE_MODEL_FAST: "anthropic-fast",
    });
    await buildAndGenerateReply(turn(trigger("hello")));
    expect(sent()).toMatchObject({
      type,
      model: config[key],
      maxTokens: 16_384,
      thinkingEnabled: true,
      username: "alice",
      traceId: "trace-1",
    });
  });
});
