// ============================================================
// InteractionDispatch: a button or a command, to whoever handles it
// ============================================================

import type {
  ChatInputCommandInteraction,
  Client,
  Collection,
  Interaction,
  MessageContextMenuCommandInteraction,
} from "discord.js";
import type { MongoClient } from "mongodb";

import { commandFor, isMessageCommand } from "#root/commands/types.ts";
import type { RegisteredCommand } from "#root/commands/types.ts";
import LogFormatter from "#root/formatters/LogFormatter.ts";
import ButtonRouter from "#root/services/discord/ButtonRouter.ts";
import { startCooldown } from "#root/services/discord/CommandCooldowns.ts";

async function dispatchCommand(
  client: Client,
  interaction:
    | ChatInputCommandInteraction
    | MessageContextMenuCommandInteraction,
) {
  const functionName = "dispatchCommand";
  const command = commandFor(
    (
      client as Client & {
        commands: Collection<string, RegisteredCommand>;
      }
    ).commands,
    interaction,
  );

  if (!command) {
    console.error(...LogFormatter.commandNotFound(functionName, interaction));
    return;
  }

  // ── Central guards (commands opt in via their Command metadata) ──
  if (command.guildOnly && !interaction.guild) {
    await interaction.reply({
      content: "This command can only be used in a server!",
      ephemeral: true,
    });
    return;
  }

  if (command.botPermissions?.length && interaction.guild) {
    const me = interaction.guild.members.me;
    const missing = command.botPermissions.filter(
      (permission: bigint) => !me?.permissions.has(permission),
    );
    if (missing.length > 0) {
      await interaction.reply({
        content:
          "I don't have the permissions I need to run this command here!",
        ephemeral: true,
      });
      return;
    }
  }

  if (command.cooldownSeconds) {
    const readyMs = startCooldown(interaction, command.cooldownSeconds);
    if (readyMs !== null) {
      await interaction.reply({
        content: `⏳ Slow down — you can use ${interaction.isChatInputCommand() ? `/${interaction.commandName}` : `"${interaction.commandName}"`} again <t:${Math.ceil(readyMs / 1000)}:R>.`,
        ephemeral: true,
      });
      return;
    }
  }

  try {
    if (isMessageCommand(command)) {
      await command.execute(
        interaction as MessageContextMenuCommandInteraction,
      );
    } else {
      await command.execute(interaction as ChatInputCommandInteraction);
    }
  } catch (error: unknown) {
    // Always log — a command failure must never be silent.
    console.log(
      ...LogFormatter.commandError(functionName, interaction, error as Error),
    );
    const errorReply = {
      content: "There was an error while executing this command!",
    };
    try {
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply(errorReply);
      } else {
        await interaction.reply({ ...errorReply, ephemeral: true });
      }
    } catch {
      // Interaction token expired — nothing more we can do.
    }
  }
}

export async function luposOnInteractionCreate(
  client: Client,
  mongo: MongoClient,
  interaction: Interaction,
) {
  const functionName = "luposOnInteractionCreate";
  if (interaction.isButton() || interaction.isStringSelectMenu()) {
    await ButtonRouter.dispatch(client, interaction);
  } else if (interaction.isChatInputCommand()) {
    console.log(
      ...LogFormatter.interactionCreateCommand(functionName, interaction),
    );
    if (interaction.commandName === "ping") {
      await interaction.reply("Pong!");
      return;
    }
    await dispatchCommand(client, interaction);
  } else if (interaction.isMessageContextMenuCommand()) {
    console.log(
      ...LogFormatter.interactionCreateCommand(functionName, interaction),
    );
    await dispatchCommand(client, interaction);
  }
}
