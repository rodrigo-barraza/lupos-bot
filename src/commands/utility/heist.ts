import { SlashCommandBuilder } from "discord.js";
import { executeHeist } from "./heist/heistGame.ts";

export default {
  data: new SlashCommandBuilder()
    .setName("heist")
    .setDescription(
      "Assemble a crew and raid the wolf's gold hoard - three stages, big scores, real consequences",
    ),

  guildOnly: true,

  execute: executeHeist,
};
