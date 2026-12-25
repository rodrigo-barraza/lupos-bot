import {
  ApplicationCommandType,
  Collection,
  MessageFlags,
  SlashCommandBuilder,
} from "discord.js";
import type { Message, MessageContextMenuCommandInteraction } from "discord.js";

const state = vi.hoisted(() => ({ contentIntent: false, reanswering: false }));

vi.mock("#root/config.ts", () => ({
  default: { GUILD_ID_GROBBULUS: "249010731910037507" },
}));
vi.mock("#root/wrappers/DiscordWrapper.ts", () => ({
  default: {},
  hasGatewayIntent: vi.fn(() => state.contentIntent),
  isMessageContentWithheld: vi.fn(
    (message: { content?: string; attachments?: { size: number } }) =>
      !state.contentIntent && !message.content && !message.attachments?.size,
  ),
}));
vi.mock("#root/services/discord/ChannelSessionCache.ts", () => ({
  default: { invalidate: vi.fn() },
}));
vi.mock("#root/services/discord/IncomingMessages.ts", () => ({
  reanswerAfterShow: vi.fn(async () => state.reanswering),
}));

const showLupos = (await import("../showLupos.ts")).default;
const { SHOW_LUPOS } = await import("../showLupos.ts");
const { commandFor, isMessageCommand } =
  await import("#root/commands/types.ts");
const { buildGuildCommandPayload } =
  await import("#root/services/CommandSyncService.ts");
const { clearLends, withLentContent } =
  await import("#root/services/discord/LentMessages.ts");
const ChannelSessionCache = (
  await import("#root/services/discord/ChannelSessionCache.ts")
).default;
const { reanswerAfterShow } =
  await import("#root/services/discord/IncomingMessages.ts");

const LUPOS_ID = "1198099566088699904";
const WHITEMANE_ID = "609471635308937237";
const POLITICS_ID = "762734438375096380";
const SHOWN_ID = "1560366489477976085";

function makeShown({
  content = "I beat chatter in-game and posted clip",
  authorId = "296463274340384769",
  guildId = WHITEMANE_ID,
  mentionsLupos = false,
} = {}) {
  return {
    id: SHOWN_ID,
    guildId,
    channelId: POLITICS_ID,
    content,
    attachments: new Collection(),
    embeds: [],
    editedTimestamp: null,
    author: { id: authorId, displayName: "glitterbug" },
    member: { displayName: "glitterbug" },
    mentions: {
      users: new Collection(mentionsLupos ? [[LUPOS_ID, {}]] : []),
    },
  };
}

function makeInteraction(shown: ReturnType<typeof makeShown>) {
  return {
    client: { user: { id: LUPOS_ID } },
    user: { id: "166745313258897409", username: "rod.dev" },
    targetMessage: shown,
    deferReply: vi.fn(async () => {}),
    editReply: vi.fn(async () => {}),
  };
}

async function run(shown: ReturnType<typeof makeShown>) {
  const interaction = makeInteraction(shown);
  await showLupos.execute(
    interaction as unknown as MessageContextMenuCommandInteraction,
  );
  expect(interaction.deferReply).toHaveBeenCalledWith({
    flags: MessageFlags.Ephemeral,
  });
  const [[{ content }]] = interaction.editReply.mock.calls as unknown as [
    [{ content: string }],
  ][];
  return content;
}

/** What a turn would read for the shown message: Discord's blank copy, after lends. */
function readByTurn() {
  return withLentContent({
    ...makeShown({ content: "" }),
  } as unknown as Message);
}

beforeEach(() => {
  clearLends();
  state.contentIntent = false;
  state.reanswering = false;
  vi.clearAllMocks();
});

describe("Show Lupos", () => {
  it("is a message context-menu command, registered beside the slash commands", () => {
    expect(showLupos.data.toJSON()).toMatchObject({
      name: SHOW_LUPOS,
      type: ApplicationCommandType.Message,
    });
    expect(isMessageCommand(showLupos)).toBe(true);
    const slash = {
      data: new SlashCommandBuilder().setName("roll").setDescription("Roll"),
      execute: async () => {},
    };
    expect(isMessageCommand(slash)).toBe(false);
    expect(
      buildGuildCommandPayload([slash, showLupos], WHITEMANE_ID).map(
        (command) => [
          command.name,
          command.type ?? ApplicationCommandType.ChatInput,
        ],
      ),
    ).toEqual([
      ["roll", ApplicationCommandType.ChatInput],
      [SHOW_LUPOS, ApplicationCommandType.Message],
    ]);
  });

  it("lends the message to his turns and says how to ask about it", async () => {
    expect(readByTurn()!.content).toBe("");
    const answer = await run(makeShown());
    expect(answer).toBe(
      "👀 Lupos can see glitterbug's message now. Reply to it and @ him to ask about it.",
    );
    expect(readByTurn()!.content).toBe(
      "I beat chatter in-game and posted clip",
    );
    expect(ChannelSessionCache.invalidate).toHaveBeenCalledWith(POLITICS_ID);
    expect(reanswerAfterShow).toHaveBeenCalledWith(
      expect.objectContaining({ user: { id: LUPOS_ID } }),
      expect.objectContaining({ id: SHOWN_ID }),
      "166745313258897409",
    );
  });

  it("says he's answering when it takes up the ask they just made", async () => {
    state.reanswering = true;
    expect(await run(makeShown())).toBe(
      "👀 Lupos can see glitterbug's message now, and he's answering what you asked him about it.",
    );
  });

  it("still lends when looking for the earlier ask fails", async () => {
    vi.mocked(reanswerAfterShow).mockRejectedValueOnce(
      new Error("Missing Access"),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await run(makeShown())).toContain("Reply to it and @ him");
    expect(readByTurn()!.content).toBe(
      "I beat chatter in-game and posted clip",
    );
  });

  it("lends nothing he can already see, or that holds nothing", async () => {
    expect(await run(makeShown({ authorId: LUPOS_ID }))).toBe(
      "That's Lupos's own message, so he can already see it.",
    );
    expect(await run(makeShown({ mentionsLupos: true }))).toBe(
      "That message @mentions Lupos, so he can already see it.",
    );
    expect(await run(makeShown({ content: "" }))).toBe(
      "There's nothing in that message for Lupos to read.",
    );
    state.contentIntent = true;
    expect(await run(makeShown())).toBe(
      "Lupos can already read every message here. Reply to it and @ him.",
    );
    state.contentIntent = false;
    expect(await run(makeShown({ guildId: "249010731910037507" }))).toBe(
      "Lupos doesn't chat in this server.",
    );
    expect(readByTurn()!.content).toBe("");
    expect(ChannelSessionCache.invalidate).not.toHaveBeenCalled();
    expect(reanswerAfterShow).not.toHaveBeenCalled();
  });
});

describe("routing an interaction to its command", () => {
  const roll = {
    data: new SlashCommandBuilder().setName("roll").setDescription("Roll"),
    execute: async () => {},
  };
  const commands = new Collection([
    ["roll", roll],
    [SHOW_LUPOS, showLupos],
  ]) as never;
  const interaction = (commandName: string, isMessageContextMenu: boolean) => ({
    commandName,
    isMessageContextMenuCommand: () => isMessageContextMenu,
  });

  it("sends a right-click on a message to its message command", () => {
    expect(commandFor(commands, interaction(SHOW_LUPOS, true))).toBe(showLupos);
  });

  it("sends a slash command to its slash command", () => {
    expect(commandFor(commands, interaction("roll", false))).toBe(roll);
  });

  it("never crosses the two kinds, or runs an unknown name", () => {
    expect(
      commandFor(commands, interaction(SHOW_LUPOS, false)),
    ).toBeUndefined();
    expect(commandFor(commands, interaction("roll", true))).toBeUndefined();
    expect(commandFor(commands, interaction("nope", false))).toBeUndefined();
  });
});
