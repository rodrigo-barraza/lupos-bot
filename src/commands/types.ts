import { ContextMenuCommandBuilder } from "discord.js";
import type {
  ChatInputCommandInteraction,
  MessageContextMenuCommandInteraction,
  SlashCommandBuilder,
  SlashCommandOptionsOnlyBuilder,
  SlashCommandSubcommandsOnlyBuilder,
} from "discord.js";

/**
 * Optional guards every command can opt into.
 *
 * The dispatcher (InteractionDispatch.luposOnInteractionCreate) enforces them
 * centrally so command files don't each re-implement guild checks,
 * permission checks, cooldowns, and error replies.
 */
interface CommandGuards {
  /** Reject use outside guilds with an ephemeral reply. */
  guildOnly?: boolean;
  /** Bot permissions required in the guild (PermissionFlagsBits values). */
  botPermissions?: bigint[];
  /**
   * Per-user cooldown in seconds, enforced in memory. A command that did
   * nothing for the member hands it back with giveBackCooldown.
   */
  cooldownSeconds?: number;
  /**
   * Restrict Discord registration to these guild IDs (deploy-commands
   * skips the command for other guilds). Omit to register everywhere.
   */
  guildIds?: string[];
}

/** Shared slash-command contract. */
export interface Command extends CommandGuards {
  data:
    | SlashCommandBuilder
    | SlashCommandOptionsOnlyBuilder
    | SlashCommandSubcommandsOnlyBuilder;
  execute(interaction: ChatInputCommandInteraction): Promise<void>;
}

/** A message context-menu command (right-click a message → Apps). */
export interface MessageCommand extends CommandGuards {
  data: ContextMenuCommandBuilder;
  execute(interaction: MessageContextMenuCommandInteraction): Promise<void>;
}

/** Anything the loader puts in client.commands. */
export type RegisteredCommand = Command | MessageCommand;

export function isMessageCommand(
  command: RegisteredCommand,
): command is MessageCommand {
  return command.data instanceof ContextMenuCommandBuilder;
}

/**
 * The loaded command an interaction runs: the one with its name, as long
 * as a message command only answers a message context-menu interaction
 * and a slash command only a slash one.
 */
export function commandFor(
  commands: ReadonlyMap<string, RegisteredCommand>,
  interaction: { commandName: string; isMessageContextMenuCommand(): boolean },
): RegisteredCommand | undefined {
  const command = commands.get(interaction.commandName);
  if (!command) return undefined;
  return isMessageCommand(command) === interaction.isMessageContextMenuCommand()
    ? command
    : undefined;
}
