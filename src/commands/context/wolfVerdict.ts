// ============================================================
// Wolf Verdict — right-click a message → Apps → Wolf Verdict
// ============================================================
// One tap for "@Lupos, settle this" on a message: he reads it and the
// exchange around it and rules on it in character (Pack Court, the
// persona's verdict rules). See services/discord/ContextAsk.ts.
// ============================================================

import {
  ApplicationCommandType,
  ContextMenuCommandBuilder,
  MessageFlags,
} from "discord.js";
import type { MessageContextMenuCommandInteraction } from "discord.js";

import type { MessageCommand } from "#root/commands/types.ts";
import { sendAsk } from "#root/services/discord/ContextAsk.ts";

export const WOLF_VERDICT = "Wolf Verdict";
export const WOLF_VERDICT_WORDS =
  "Wolf Verdict: settle this. Who's right, who's wrong, and what's the sentence?";

const wolfVerdict: MessageCommand = {
  data: new ContextMenuCommandBuilder()
    .setName(WOLF_VERDICT)
    .setType(ApplicationCommandType.Message),
  guildOnly: true,
  cooldownSeconds: 10,
  async execute(interaction: MessageContextMenuCommandInteraction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await interaction.editReply({
      content: await sendAsk(
        interaction,
        WOLF_VERDICT_WORDS,
        "⚖️ Lupos is weighing it. His verdict will reply to that message.",
      ),
    });
  },
};

export default wolfVerdict;
