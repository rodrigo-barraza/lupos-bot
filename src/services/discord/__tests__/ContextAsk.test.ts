// The right-click asks ("Wolf Verdict", "Lupos: Draw This") become the
// message the member would have typed: a reply to the right-clicked
// message, from them, @mentioning Lupos — and that ask goes through
// processMessage, with his answer replying to the right-clicked message.

import { describe, expect, it, vi, beforeEach } from "vitest";
import { Client, ClientUser, User } from "discord.js";

const localMongo = { name: "local" };
const processMessage = vi.fn(async () => {});
vi.mock("#root/config.ts", () => ({
  default: { GUILD_ID_GROBBULUS: "249010731910037507" },
}));
vi.mock("#root/services/MongoService.ts", () => ({
  default: { getClient: () => localMongo },
}));
vi.mock("#root/services/DiscordService.ts", () => ({ processMessage }));

const { askFromInteraction, sendAsk } = await import("../ContextAsk.ts");
const { WOLF_VERDICT_WORDS } =
  await import("#root/commands/context/wolfVerdict.ts");

const LUPOS_ID = "1198099566088699904";
const RODRIGO_ID = "166745313258897409";
const GUILD_ID = "609471635308937237";
const CHANNEL_ID = "762734438375096380";
const TARGET_ID = "1560366489477976085";
const INTERACTION_ID = "1560366999999999999";

function interactionOn(guildId = GUILD_ID) {
  const client = new Client({ intents: [] });
  const make = <T>(cls: unknown, data: object) =>
    Reflect.construct(cls as new (...args: unknown[]) => T, [client, data]);
  client.user = make<ClientUser>(ClientUser, {
    id: LUPOS_ID,
    username: "Lupos",
    discriminator: "0",
    bot: true,
  });
  const user = make<User>(User, {
    id: RODRIGO_ID,
    username: "rod.dev",
    discriminator: "0",
  });
  const target = {
    id: TARGET_ID,
    guildId,
    channelId: CHANNEL_ID,
    reply: vi.fn(async () => ({ id: "answer" })),
    react: vi.fn(async () => {}),
  };
  return {
    interaction: {
      id: INTERACTION_ID,
      createdTimestamp: Date.parse("2026-12-11T20:00:00Z"),
      client,
      user,
      targetMessage: target,
    } as never,
    target,
    client,
  };
}

beforeEach(() => {
  processMessage.mockClear();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("a right-click ask", () => {
  it("is the reply the member would have typed, @mentioning Lupos", () => {
    const { interaction } = interactionOn();
    const ask = askFromInteraction(interaction, WOLF_VERDICT_WORDS);
    expect(ask.id).toBe(INTERACTION_ID);
    expect(ask.author.id).toBe(RODRIGO_ID);
    expect(ask.guildId).toBe(GUILD_ID);
    expect(ask.channelId).toBe(CHANNEL_ID);
    expect(ask.content).toBe(`<@${LUPOS_ID}> ${WOLF_VERDICT_WORDS}`);
    expect(ask.mentions.users.has(LUPOS_ID)).toBe(true);
    expect(ask.reference?.messageId).toBe(TARGET_ID);
  });

  it("answers by replying to the message that was right-clicked", async () => {
    const { interaction, target } = interactionOn();
    const ask = askFromInteraction(interaction, "draw this");
    await ask.reply("here");
    await ask.react("⏳");
    expect(target.reply).toHaveBeenCalledWith("here");
    expect(target.react).toHaveBeenCalledWith("⏳");
  });

  it("fetches as itself, never asking Discord for an id it doesn't have", async () => {
    const { interaction, client } = interactionOn();
    const rest = vi.spyOn(client.rest, "get");
    const ask = askFromInteraction(interaction, "draw this");
    expect(await ask.fetch()).toBe(ask);
    expect(rest).not.toHaveBeenCalled();
  });

  it("goes through processMessage as a new message", async () => {
    const { interaction, client } = interactionOn();
    const line = await sendAsk(interaction, "draw this", "on it");
    expect(line).toBe("on it");
    expect(processMessage).toHaveBeenCalledWith(
      client,
      { mongo: localMongo, localMongo },
      expect.objectContaining({ id: INTERACTION_ID }),
      "CREATE",
    );
  });

  it("is refused where Lupos doesn't chat", async () => {
    const { interaction } = interactionOn("249010731910037507");
    expect(await sendAsk(interaction, "draw this", "on it")).toBe(
      "Lupos doesn't chat in this server.",
    );
    expect(processMessage).not.toHaveBeenCalled();
  });
});
