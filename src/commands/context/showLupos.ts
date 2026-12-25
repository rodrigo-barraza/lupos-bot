// ============================================================
// Show Lupos — right-click a message → Apps → Show Lupos
// ============================================================
// Without the MessageContent intent Discord hides from Lupos every
// message that doesn't @-mention him, including the one somebody
// replies to when they ask him about it. A message context-menu
// command is the one way past that Discord offers: its interaction
// carries the target message in full. Showing a message lends that
// copy to his turns (LentMessages) for a day, and when the person
// showing it has just asked him about it, he takes that ask up again.
// ============================================================

import {
  ApplicationCommandType,
  ContextMenuCommandBuilder,
  GatewayIntentBits,
  MessageFlags,
} from "discord.js";
import type { MessageContextMenuCommandInteraction } from "discord.js";

import config from "#root/config.ts";
import type { MessageCommand } from "#root/commands/types.ts";
import ChannelSessionCache from "#root/services/discord/ChannelSessionCache.ts";
import { lendMessage } from "#root/services/discord/LentMessages.ts";
import { hasGatewayIntent } from "#root/wrappers/DiscordWrapper.ts";

export const SHOW_LUPOS = "Show Lupos";

/** Lend the target message to Lupos; returns the (ephemeral) answer. */
export async function showMessageToLupos(
  interaction: MessageContextMenuCommandInteraction,
): Promise<string> {
  const { client, targetMessage: shown, user } = interaction;
  const lupos = client.user;
  if (shown.guildId === config.GUILD_ID_GROBBULUS) {
    return "Lupos doesn't chat in this server.";
  }
  if (hasGatewayIntent(client, GatewayIntentBits.MessageContent)) {
    return "Lupos can already read every message here. Reply to it and @ him.";
  }
  if (shown.author.id === lupos.id) {
    return "That's Lupos's own message, so he can already see it.";
  }
  if (shown.mentions.users.has(lupos.id)) {
    return "That message @mentions Lupos, so he can already see it.";
  }
  if (!lendMessage(shown)) {
    return "There's nothing in that message for Lupos to read.";
  }
  // A frozen session still holds Discord's blank copy of it.
  ChannelSessionCache.invalidate(shown.channelId);
  console.log(
    `👀 [${SHOW_LUPOS}] ${user.username} showed Lupos message ${shown.id} in channel ${shown.channelId}.`,
  );

  const author = shown.member?.displayName ?? shown.author.displayName;
  const { reanswerAfterShow } =
    await import("#root/services/discord/IncomingMessages.ts");
  const reanswering = await reanswerAfterShow(client, shown, user.id).catch(
    (error: unknown) => {
      console.error(
        `❌ [${SHOW_LUPOS}] Could not look for an ask about ${shown.id}:`,
        error,
      );
      return false;
    },
  );
  return reanswering
    ? `👀 Lupos can see ${author}'s message now, and he's answering what you asked him about it.`
    : `👀 Lupos can see ${author}'s message now. Reply to it and @ him to ask about it.`;
}

const showLupos: MessageCommand = {
  data: new ContextMenuCommandBuilder()
    .setName(SHOW_LUPOS)
    .setType(ApplicationCommandType.Message),
  guildOnly: true,
  cooldownSeconds: 3,
  async execute(interaction: MessageContextMenuCommandInteraction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await interaction.editReply({
      content: await showMessageToLupos(interaction),
    });
  },
};

export default showLupos;
