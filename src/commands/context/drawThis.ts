// ============================================================
// Lupos: Draw This — right-click a message → Apps → Lupos: Draw This
// ============================================================
// One tap for "@Lupos draw this" on a message: its words, its images
// and the images up its reply chain are his material (remix chains).
// See services/discord/ContextAsk.ts.
// ============================================================

import {
  ApplicationCommandType,
  ContextMenuCommandBuilder,
  MessageFlags,
} from "discord.js";
import type { MessageContextMenuCommandInteraction } from "discord.js";

import type { MessageCommand } from "#root/commands/types.ts";
import { sendAsk } from "#root/services/discord/ContextAsk.ts";

export const DRAW_THIS = "Lupos: Draw This";
export const DRAW_THIS_WORDS = "draw this";

const drawThis: MessageCommand = {
  data: new ContextMenuCommandBuilder()
    .setName(DRAW_THIS)
    .setType(ApplicationCommandType.Message),
  guildOnly: true,
  cooldownSeconds: 10,
  async execute(interaction: MessageContextMenuCommandInteraction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await interaction.editReply({
      content: await sendAsk(
        interaction,
        DRAW_THIS_WORDS,
        "🎨 Lupos is on it. His drawing will reply to that message.",
      ),
    });
  },
};

export default drawThis;
