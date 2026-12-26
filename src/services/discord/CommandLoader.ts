// ============================================================
// CommandLoader: the commands of src/commands, onto the client
// ============================================================

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { Collection } from "discord.js";
import type { Client } from "discord.js";

import LogFormatter from "#root/formatters/LogFormatter.ts";

/** Give the client its `commands`, and load every command file into it. */
export async function loadCommands(client: Client): Promise<void> {
  // Create a collection to store your commands
  const commands = new Collection<string, unknown>();
  Object.assign(client, { commands });

  // Load all commands from the commands directory. Only descend into
  // directories — the folder also holds plain modules (types.ts).
  const foldersPath = path.join(import.meta.dirname, "..", "..", "commands");
  const commandFolders = fs
    .readdirSync(foldersPath, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);

  for (const folder of commandFolders) {
    const commandsPath = path.join(foldersPath, folder);
    // Source runs directly under Node's type-stripping (no build), so
    // command files are .ts. Keep .js for safety, but never load .d.ts
    // declaration files.
    const commandFiles = fs
      .readdirSync(commandsPath)
      .filter(
        (file: string) =>
          (file.endsWith(".ts") || file.endsWith(".js")) &&
          !file.endsWith(".d.ts"),
      );

    for (const file of commandFiles) {
      const filePath = path.join(commandsPath, file);
      const command = (await import(pathToFileURL(filePath).href)).default;

      if (!command) {
        console.log(`[WARNING] Skipping ${file} — no default export found.`);
        continue;
      }

      if ("data" in command && "execute" in command) {
        commands.set(command.data.name, command);
        console.log(...LogFormatter.commandLoaded(command.data.name));
      } else {
        console.error(...LogFormatter.commandFailedToLoad(command.data.name));
      }
    }
  }
}
