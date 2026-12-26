import { SlashCommandBuilder, PermissionFlagsBits } from "discord.js";
import type {
  ChatInputCommandInteraction,
  SlashCommandUserOption,
  GuildMember,
} from "discord.js";
import type { Collection } from "mongodb";
import { isTimedOut } from "#root/services/discord/MemberFacts.ts";
import { getMongoDb, tryTimeoutMember } from "./commandUtils.ts";
import type { BeatupVote } from "#root/types/index.ts";
import { fetchWallet, userInfoFromMember } from "./gold/goldRepository.ts";
import { BEATUP_VICTIM_DROP_GOLD, formatGold } from "./gold/goldMath.ts";
import {
  buildScatterAssignments,
  formatScatterLine,
  scatterGold,
} from "./gold/goldScatter.ts";

// How many votes needed to trigger timeout
const VOTES_REQUIRED = 3;
// How long a voter waits to vote again, a victim is left alone and a vote counts
const COOLDOWN_MS = 1 * 60 * 60 * 1000;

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
      ...userInfoFromMember(target, target.user),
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

/** Why this member can never be voted against, or null when they can. */
function whyUntouchable(
  interaction: ChatInputCommandInteraction,
  target: GuildMember,
  now: number,
): string | null {
  if (target.user.bot) return "❌ You can't beat up a bot!";
  if (target.user.id === interaction.guild!.ownerId) {
    return "❌ You can't beat up the server owner!";
  }
  if (target.user.id === interaction.user.id) {
    return "❌ You can't beat yourself up! (Well, not like this anyway)";
  }
  if (!target.moderatable) {
    return "❌ I don't have permission to timeout this user!";
  }
  // Refused before the vote is counted, so it costs nobody their cooldown.
  if (isTimedOut(target, now)) {
    return `❌ **${target.user.username}** is already timed out!`;
  }
  return null;
}

/** One vote being cast, with where the votes and the cooldowns are kept. */
interface Ballot {
  interaction: ChatInputCommandInteraction;
  target: GuildMember;
  now: number;
  votesCollection: Collection;
  cooldownsCollection: Collection;
}

function hoursLeft(since: number, now: number) {
  return ((COOLDOWN_MS - (now - since)) / 1000 / 60 / 60).toFixed(1);
}

/** Why the voter or the target has to be left alone for now, or null. */
async function whyTooSoon(ballot: Ballot): Promise<string | null> {
  const { interaction, target, now, cooldownsCollection } = ballot;
  const voterCooldown = await cooldownsCollection.findOne({
    userId: interaction.user.id,
    guildId: interaction.guildId,
    type: "voter",
  });
  if (voterCooldown && now - voterCooldown.lastVoteTime < COOLDOWN_MS) {
    return `⏰ You can vote again in **${hoursLeft(voterCooldown.lastVoteTime, now)}** hour(s)!`;
  }

  // The target was recently timed out: there's no will to fight!
  const targetCooldown = await cooldownsCollection.findOne({
    userId: target.user.id,
    guildId: interaction.guildId,
    type: "target",
  });
  if (targetCooldown && now - targetCooldown.lastTimeoutTime < COOLDOWN_MS) {
    return `🛡️ **${target.user.username}** was recently beaten up! They're safe for another **${hoursLeft(targetCooldown.lastTimeoutTime, now)}** hour(s).`;
  }
  return null;
}

/** The votes against the target that still count. */
async function readVotes(ballot: Ballot): Promise<BeatupVote[]> {
  const voteDoc = await ballot.votesCollection.findOne({
    targetId: ballot.target.user.id,
    guildId: ballot.interaction.guildId,
  });
  if (!voteDoc) return [];
  return (voteDoc.votes as BeatupVote[]).filter(
    (vote: BeatupVote) => ballot.now - vote.timestamp < COOLDOWN_MS,
  );
}

/** Writes the votes down and starts the voter's cooldown. */
async function saveVotes(ballot: Ballot, votes: BeatupVote[]) {
  const { interaction, target, now } = ballot;
  await ballot.votesCollection.updateOne(
    {
      targetId: target.user.id,
      guildId: interaction.guildId,
    },
    {
      $set: {
        targetUsername: target.user.username,
        votes,
        updatedAt: now,
      },
    },
    { upsert: true },
  );
  await ballot.cooldownsCollection.updateOne(
    {
      userId: interaction.user.id,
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
}

/** Starts the beaten target's cooldown and clears the votes against them. */
async function closeVote(ballot: Ballot) {
  const { interaction, target, now } = ballot;
  await ballot.cooldownsCollection.updateOne(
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
  await ballot.votesCollection.deleteOne({
    targetId: target.user.id,
    guildId: interaction.guildId,
  });
}

type Move = ReturnType<typeof getRandomMove>;

/** The vote that settles it: the target is timed out, then looted. */
async function knockOut(ballot: Ballot, votes: BeatupVote[], move: Move) {
  const { interaction, target } = ballot;
  // Timeout for 1 minute (60000 milliseconds)
  const timeoutResult = await tryTimeoutMember(
    target,
    60000,
    `Beat up by ${votes.length} users via /beatup command`,
  );
  if (!timeoutResult.ok) {
    return timeoutResult.error === "missing permissions"
      ? "❌ I don't have permission to timeout this member!"
      : "❌ An error occurred while processing the vote.";
  }
  await closeVote(ballot);

  let battleMessage = "";
  // The previous voters' attacks, without specific moves
  if (votes.length > 1) {
    const previousAttacks = votes
      .slice(0, -1)
      .map((vote: BeatupVote) => `<@${vote.voterId}>'s attack!`)
      .join("\n");
    battleMessage += previousAttacks + "\n";
  }
  // The last voter's specific move
  battleMessage += `<@${interaction.user.id}> used **${move.name}** ${move.emoji}**!**\n`;
  battleMessage += `Enemy ${target.user} has been ganged up on!\n`;
  battleMessage += `It can't move for the next **1** minute!`;
  return battleMessage + (await lootVictim(interaction, target, votes));
}

function describeHit(ballot: Ballot, votes: BeatupVote[], move: Move) {
  const { interaction, target } = ballot;
  const votesNeeded = VOTES_REQUIRED - votes.length;
  return (
    `${interaction.user} used **${move.name}** ${move.emoji}**!**\n` +
    `Enemy ${target.user} is being ganged up on**!**\n` +
    `**${votesNeeded}** more ${votesNeeded === 1 ? "hit is" : "hits are"} required to knock enemy ${target.user} out**!**`
  );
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

    if (!target) {
      return interaction.reply({
        content: "❌ That user is not in this server!",
      });
    }
    const untouchable = whyUntouchable(interaction, target, now);
    if (untouchable) return interaction.reply({ content: untouchable });

    await interaction.deferReply();

    const db = getMongoDb();
    const ballot: Ballot = {
      interaction,
      target,
      now,
      votesCollection: db.collection("BeatUpGameVotes"),
      cooldownsCollection: db.collection("BeatUpGameCooldowns"),
    };
    const tooSoon = await whyTooSoon(ballot);
    if (tooSoon) return interaction.editReply({ content: tooSoon });

    const votes = await readVotes(ballot);
    if (votes.some((vote: BeatupVote) => vote.voterId === voterId)) {
      return interaction.editReply({
        content: `❌ You've already voted to beat up **${target.user.username}**!`,
      });
    }

    const move = getRandomMove();
    votes.push({
      voterId: voterId,
      voterUsername: interaction.user.username,
      timestamp: now,
    });
    await saveVotes(ballot, votes);

    await interaction.editReply({
      content:
        votes.length >= VOTES_REQUIRED
          ? await knockOut(ballot, votes, move)
          : describeHit(ballot, votes, move),
    });
  },
};
