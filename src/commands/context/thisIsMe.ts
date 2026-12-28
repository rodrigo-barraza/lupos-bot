// ============================================================
// Lupos: This Is Me — right-click your own picture → Apps
// ============================================================
// Gives Lupos the picture to draw its owner from (LookPhoto).
// ============================================================

import {
  ApplicationCommandType,
  ContextMenuCommandBuilder,
  MessageFlags,
} from "discord.js";
import type { MessageContextMenuCommandInteraction } from "discord.js";

import type { MessageCommand } from "#root/commands/types.ts";
import config from "#root/config.ts";
import { ActionError } from "#root/services/discord/AgentActionGuards.ts";
import { keepPhoto } from "#root/services/looks/LookPhoto.ts";

export const THIS_IS_ME = "Lupos: This Is Me";

/** Keep the picture; returns the line only its owner sees. */
export async function giveLuposMyPicture(
  interaction: MessageContextMenuCommandInteraction,
): Promise<string> {
  const { guildId, targetMessage, user } = interaction;
  if (!guildId || guildId === config.GUILD_ID_GROBBULUS) {
    return "Lupos doesn't draw anyone in this server.";
  }
  try {
    await keepPhoto(guildId, user.id, targetMessage);
    return '🖼️ Lupos will draw you from this picture. To take it back, tell him "forget my photo" or delete that message.';
  } catch (error: unknown) {
    if (error instanceof ActionError) return error.message;
    console.error(`❌ [${THIS_IS_ME}] Could not keep the picture:`, error);
    return "Something went wrong, so Lupos kept nothing. Try again in a minute.";
  }
}

const thisIsMe: MessageCommand = {
  data: new ContextMenuCommandBuilder()
    .setName(THIS_IS_ME)
    .setType(ApplicationCommandType.Message),
  guildOnly: true,
  cooldownSeconds: 30,
  async execute(interaction: MessageContextMenuCommandInteraction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await interaction.editReply({
      content: await giveLuposMyPicture(interaction),
    });
  },
};

export default thisIsMe;
