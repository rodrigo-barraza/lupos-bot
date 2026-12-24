import { SlashCommandBuilder, PermissionFlagsBits } from "discord.js";
import type {
  ChatInputCommandInteraction,
  SlashCommandUserOption,
  GuildMember,
} from "discord.js";
import { getMongoDb, isTimedOut, tryTimeoutMember } from "./commandUtils.ts";
import type { BeatupVote } from "#root/types/index.ts";
import { fetchWallet } from "./gold/goldRepository.ts";
import { BEATUP_VICTIM_DROP_GOLD, formatGold } from "./gold/goldMath.ts";
import {
  buildScatterAssignments,
  formatScatterLine,
  scatterGold,
} from "./gold/goldScatter.ts";

// How many votes needed to trigger timeout
const VOTES_REQUIRED = 3;

const multiHitMoves = {
  // 1-10 hits
  "POPULATION BOMB": "🐭",

  // 2-5 hits
  "BULLET SEED": "🌱",
  "ICICLE SPEAR": "🧊",
  "ROCK BLAST": "🪨",
  "PIN MISSILE": "📌",
  "FURY ATTACK": "🦅",
  "FURY SWIPES": "😾",
  BARRAGE: "🥚",
  "SPIKE CANNON": "🔫",
  "TAIL SLAP": "🦎",
  "SCALE SHOT": "🐉",
  "BONE RUSH": "🦴",
  "WATER SHURIKEN": "💧",
  "ARM THRUST": "🤜",
  "COMET PUNCH": "☄️",

  // 2 hits
  "DOUBLE KICK": "👟",
  "DUAL CHOP": "🪓",
  BONEMERANG: "🪃",
  TWINEEDLE: "🐝",
  "DOUBLE HIT": "💥",
  "DUAL WINGBEAT": "🦅",
  "GEAR GRIND": "⚙️",
  "DOUBLE IRON BASH": "🔨",

  // 3 hits
  "TRIPLE AXEL": "⛸️",
  "TRIPLE KICK": "🦵",
  "SURGING STRIKES": "🌊",
  "TRIPLE DIVE": "🌀",

  // 2 hits, other
  "DRAGON DARTS": "🎯",

  // unique mechanic
  "BEAT UP": "👥",
};

// Helper function to get random move
function getRandomMove() {
  const moves = Object.keys(multiHitMoves);
  const randomMove = moves[Math.floor(Math.random() * moves.length)];
  return {
    name: randomMove,
    emoji: multiHitMoves[randomMove as keyof typeof multiHitMoves],
  };
}

/**
 * Mob loot: the victim drops gold as they go down, split unevenly among
 * the voters who did the beating. Player-to-player transfer — no
 * inflation, and the 1h voter/target cooldowns prevent farming.
 */
async function lootVictim(
  interaction: ChatInputCommandInteraction,
  target: GuildMember,
  votes: BeatupVote[],
): Promise<string> {
  const guildId = interaction.guildId!;
  const wallet = await fetchWallet(guildId, target.user.id);
  const lootDrop = Math.max(
    0,
    Math.min(wallet?.balance ?? 0, BEATUP_VICTIM_DROP_GOLD),
  );
  if (lootDrop === 0) {
    return `\n💰 The mob rifles through ${target.user}'s pockets... empty!`;
  }
  const assignments = buildScatterAssignments(
    lootDrop,
    votes.map((vote) => ({
      userId: vote.voterId,
      username: vote.voterUsername ?? vote.voterId,
      displayName: vote.voterUsername ?? vote.voterId,
    })),
  );
  const loot = await scatterGold(
    guildId,
    {
      userId: target.user.id,
      username: target.user.username,
      displayName: target.displayName,
    },
    assignments,
    { drop: "beatup_drop", pickup: "beatup_loot" },
    interaction.id,
    {
      drop: { voters: votes.map((vote) => vote.voterId) },
      pickup: { victim: target.user.id },
    },
  );
  return loot.ok
    ? `\n💰 ${target.user} drops **${formatGold(lootDrop)}** as they go down... ${formatScatterLine(assignments)}`
    : "";
}

export default {
  data: new SlashCommandBuilder()
    .setName("beatup")
    .setDescription("Vote to time out a user for 1 minute (requires 3 votes)")
    .addUserOption((option: SlashCommandUserOption) =>
      option
        .setName("target")
        .setDescription("The user to vote against")
        .setRequired(true),
    ),

  guildOnly: true,
  botPermissions: [PermissionFlagsBits.ModerateMembers],

  async execute(interaction: ChatInputCommandInteraction) {
    const voterId = interaction.user.id;
    const target = interaction.options.getMember(
      "target",
    ) as GuildMember | null;
    const now = Date.now();
    const cooldownAmount = 1 * 60 * 60 * 1000; // 1 hours

    // Validate target
    if (!target) {
      return interaction.reply({
        content: "❌ That user is not in this server!",
      });
    }

    if (target.user.bot) {
      return interaction.reply({
        content: "❌ You can't beat up a bot!",
      });
    }

    if (target.user.id === interaction.guild!.ownerId) {
      return interaction.reply({
        content: "❌ You can't beat up the server owner!",
      });
    }

    if (target.user.id === voterId) {
      return interaction.reply({
        content: "❌ You can't beat yourself up! (Well, not like this anyway)",
      });
    }

    if (!target.moderatable) {
      return interaction.reply({
        content: "❌ I don't have permission to timeout this user!",
      });
    }

    // Refused before the vote is counted, so it costs nobody their cooldown.
    if (isTimedOut(target, now)) {
      return interaction.reply({
        content: `❌ **${target.user.username}** is already timed out!`,
      });
    }

    await interaction.deferReply();

    const db = getMongoDb();
    const beatupVotesCollection = db.collection("BeatUpGameVotes");
    const beatupCooldownsCollection = db.collection("BeatUpGameCooldowns");

    // Check if voter is on cooldown
    const voterCooldown = await beatupCooldownsCollection.findOne({
      userId: voterId,
      guildId: interaction.guildId,
      type: "voter",
    });

    if (voterCooldown && now - voterCooldown.lastVoteTime < cooldownAmount) {
      const timeLeft = (
        (cooldownAmount - (now - voterCooldown.lastVoteTime)) /
        1000 /
        60 /
        60
      ).toFixed(1);
      return interaction.editReply({
        content: `⏰ You can vote again in **${timeLeft}** hour(s)!`,
      });
    }

    // Check if target is on cooldown (was recently timed out)
    const targetCooldown = await beatupCooldownsCollection.findOne({
      userId: target.user.id,
      guildId: interaction.guildId,
      type: "target",
    });

    if (
      targetCooldown &&
      now - targetCooldown.lastTimeoutTime < cooldownAmount
    ) {
      const timeLeft = (
        (cooldownAmount - (now - targetCooldown.lastTimeoutTime)) /
        1000 /
        60 /
        60
      ).toFixed(1);
      return interaction.editReply({
        // There's no will to fight!
        content: `🛡️ **${target.user.username}** was recently beaten up! They're safe for another **${timeLeft}** hour(s).`,
      });
    }

    // Get current votes for target
    const voteDoc = await beatupVotesCollection.findOne({
      targetId: target.user.id,
      guildId: interaction.guildId,
    });

    let currentVotes: BeatupVote[] = [];
    if (voteDoc) {
      // Filter out expired votes (older than 24 hours)
      currentVotes = (voteDoc.votes as BeatupVote[]).filter(
        (vote: BeatupVote) => now - vote.timestamp < cooldownAmount,
      );
    }

    // Check if user already voted
    if (currentVotes.some((vote: BeatupVote) => vote.voterId === voterId)) {
      return interaction.editReply({
        content: `❌ You've already voted to beat up **${target.user.username}**!`,
      });
    }

    // Get random move
    const move = getRandomMove();

    // Add new vote
    currentVotes.push({
      voterId: voterId,
      voterUsername: interaction.user.username,
      timestamp: now,
    });

    // Update votes in database
    await beatupVotesCollection.updateOne(
      {
        targetId: target.user.id,
        guildId: interaction.guildId,
      },
      {
        $set: {
          targetUsername: target.user.username,
          votes: currentVotes,
          updatedAt: now,
        },
      },
      { upsert: true },
    );

    // Update voter cooldown
    await beatupCooldownsCollection.updateOne(
      {
        userId: voterId,
        guildId: interaction.guildId,
        type: "voter",
      },
      {
        $set: {
          username: interaction.user.username,
          lastVoteTime: now,
        },
      },
      { upsert: true },
    );

    const votesNeeded = VOTES_REQUIRED - currentVotes.length;

    // Check if we have enough votes
    if (currentVotes.length >= VOTES_REQUIRED) {
      // Timeout for 1 minute (60000 milliseconds)
      const timeoutResult = await tryTimeoutMember(
        target,
        60000,
        `Beat up by ${currentVotes.length} users via /beatup command`,
      );

      if (!timeoutResult.ok) {
        return interaction.editReply({
          content:
            timeoutResult.error === "missing permissions"
              ? "❌ I don't have permission to timeout this member!"
              : "❌ An error occurred while processing the vote.",
        });
      }

      // Record target cooldown
      await beatupCooldownsCollection.updateOne(
        {
          userId: target.user.id,
          guildId: interaction.guildId,
          type: "target",
        },
        {
          $set: {
            username: target.user.username,
            lastTimeoutTime: now,
          },
        },
        { upsert: true },
      );

      // Clear votes for this target
      await beatupVotesCollection.deleteOne({
        targetId: target.user.id,
        guildId: interaction.guildId,
      });

      // Format battle message
      let battleMessage = "";

      // Show all previous voters' attacks (without specific moves)
      if (currentVotes.length > 1) {
        const previousAttacks = currentVotes
          .slice(0, -1)
          .map((vote: BeatupVote) => `<@${vote.voterId}>'s attack!`)
          .join("\n");
        battleMessage += previousAttacks + "\n";
      }

      // Show the last voter's specific move
      battleMessage += `<@${voterId}> used **${move.name}** ${move.emoji}**!**\n`;
      battleMessage += `Enemy ${target.user} has been ganged up on!\n`;
      battleMessage += `It can't move for the next **1** minute!`;

      battleMessage += await lootVictim(interaction, target, currentVotes);

      await interaction.editReply({ content: battleMessage });
    } else {
      // Not enough votes yet
      await interaction.editReply({
        content:
          `${interaction.user} used **${move.name}** ${move.emoji}**!**\n` +
          `Enemy ${target.user} is being ganged up on**!**\n` +
          `**${votesNeeded}** more ${votesNeeded === 1 ? "hit is" : "hits are"} required to knock enemy ${target.user} out**!**`,
      });
    }
  },
};
