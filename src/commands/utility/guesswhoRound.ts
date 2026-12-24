/**
 * One round of Guess Who: from the posted quote to the revealed answer.
 *
 * A click is a guess the moment it arrives. It is saved afterwards, points
 * and gold together and once per member, and the round reveals its answer
 * only when every guess it took is saved.
 */

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  RESTJSONErrorCodes,
} from "discord.js";
import type {
  ButtonInteraction,
  ChatInputCommandInteraction,
  GuildMember,
  InteractionCollector,
  Message,
} from "discord.js";
import { isRefusal } from "#root/services/discord/errors.ts";
import { WRONG_GUESS_ROASTS } from "../../constants/GuessWhoConstants.ts";
import { clipped } from "#root/services/discord/ReplyChunks.ts";
import { getMongoDb } from "./commandUtils.ts";
import { replyPrivately } from "./deathroll/posting.ts";
import { GUESSWHO_CORRECT_GOLD } from "./gold/goldMath.ts";
import { creditGold, userInfoFromMember } from "./gold/goldRepository.ts";
import { resolveUnanswered, tryOnce } from "./gold/goldTransaction.ts";
import type { GoldAttempt } from "./gold/goldTransaction.ts";
import { settleGold } from "./gold/settlement.ts";

export interface GuessOption {
  userId: string;
  displayName: string;
  isCorrect: boolean;
}

export interface Quote {
  content: string;
  createdTimestamp: number;
  link: string;
  /** The period it was searched in, as the footer names it. */
  periodLabel: string;
}

/** A guess as it was saved. */
interface Guess {
  guessedUserId: string;
  isCorrect: boolean;
  /** The player's total right after this guess. */
  score: number;
}

interface Round {
  interaction: ChatInputCommandInteraction;
  quote: Quote;
  options: GuessOption[];
  endsAt: number;
  /** Everyone who has guessed, by the saving of their guess. */
  claims: Map<string, Promise<void>>;
  /** How many guesses of a player's could not be saved. */
  failures: Map<string, number>;
  /** Players whose last guess may or may not have been saved. */
  unanswered: Set<string>;
  /** The saved guesses by player, in the order they were saved. */
  guesses: Map<string, Guess>;
  /** What the players read about them. */
  log: string[];
  /** Whether its ending was sent as a new message. */
  isPostedAnew: boolean;
}

const ROUND_MS = 60_000;
/** Seldom enough for Discord's rate limit on edits. */
const COUNTDOWN_MS = 5_000;

const RIGHT_POINTS = 1;
const WRONG_POINTS = -2;

/** How a round ends by itself; anything else took its message away. */
const ROUND_END_REASONS = ["time", "correct_answer", "all_eliminated"];

/** Discord refuses an embed whose field holds more than this. */
const FIELD_VALUE_LIMIT = 1024;

// ─── State ────────────────────────────────────────────────────────────

/** The options nobody has guessed wrongly yet. */
function openOptions({ options, guesses }: Round) {
  const guessed = new Set(
    [...guesses.values()].map(({ guessedUserId }) => guessedUserId),
  );
  return options.filter(
    ({ userId, isCorrect }) => isCorrect || !guessed.has(userId),
  );
}

const nameOf = ({ options }: Round, userId: string) =>
  options.find((option) => option.userId === userId)?.displayName ?? "Unknown";

// ─── Rendering ────────────────────────────────────────────────────────

/** The latest guesses that fit one embed field, and how many came before. */
function fitGuesses(lines: string[]): string {
  for (let hidden = 0; hidden < lines.length; hidden++) {
    const shown = lines.slice(hidden).join("\n");
    const text =
      hidden === 0
        ? shown
        : `-# +${hidden} earlier guess${hidden === 1 ? "" : "es"}\n${shown}`;
    if (text.length <= FIELD_VALUE_LIMIT) return text;
  }
  return clipped(lines.at(-1) ?? "", FIELD_VALUE_LIMIT);
}

function quoteLines(text: string): string {
  return text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

function buildEmbed({ quote }: Round, titleSuffix: string, color: number) {
  const { content, createdTimestamp, periodLabel } = quote;
  return new EmbedBuilder()
    .setTitle(`❓ Guess Who? ${titleSuffix}`)
    .setDescription(`**Guess who said this:**\n\n${quoteLines(content)}`)
    .setColor(color)
    .setFooter({
      text: `Message from ${new Date(createdTimestamp).toLocaleDateString()} • Time period: ${periodLabel}`,
    });
}

/** Two rows, because Discord takes at most five buttons in one. */
function buildRows(
  options: GuessOption[],
  build: (option: GuessOption) => ButtonBuilder,
) {
  const buttons = options.map(build);
  return [buttons.slice(0, 4), buttons.slice(4)].map((row) =>
    new ActionRowBuilder<ButtonBuilder>().addComponents(row),
  );
}

/** The message while guesses are taken. */
function renderOpen(round: Round) {
  const { interaction, options, endsAt, log } = round;
  const seconds = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
  const embed = buildEmbed(round, `⏱️ ${seconds}s`, 0x5865f2);
  if (interaction.channel) {
    embed.addFields({
      name: "Channel",
      value: interaction.channel.toString(),
      inline: true,
    });
  }
  const open = openOptions(round);
  if (log.length > 0) {
    embed.addFields({
      name: `📋 Guesses (${open.length} option${open.length !== 1 ? "s" : ""} remaining)`,
      value: fitGuesses(log),
    });
  }
  const components = buildRows(options, (option) => {
    const { userId, displayName, isCorrect } = option;
    const eliminated = !open.includes(option);
    return new ButtonBuilder()
      .setCustomId(`whosthat_${userId}_${isCorrect}`)
      .setLabel(eliminated ? `✕ ${displayName}` : displayName)
      .setStyle(eliminated ? ButtonStyle.Secondary : ButtonStyle.Primary)
      .setDisabled(eliminated);
  });
  return { embeds: [embed], components };
}

const SOLVED = 0x57f287;

/** How it ended, by the guesses rather than by what stopped the round. */
function describeEnding(round: Round) {
  const answer = round.options.find(({ isCorrect }) => isCorrect)?.displayName;
  const winners = [...round.guesses].filter(([, guess]) => guess.isCorrect);
  if (winners.length > 0) {
    return {
      color: SOLVED,
      name: "🎉 Winner(s)",
      value: fitGuesses(
        winners.map(
          ([userId, { score }]) =>
            `<@${userId}> (+${RIGHT_POINTS} → **${score}** points)`,
        ),
      ),
    };
  }
  if (openOptions(round).length === 1) {
    return {
      color: SOLVED,
      name: "🎯 Process of Elimination!",
      value: `All wrong answers eliminated — it was **${answer}**!`,
    };
  }
  return {
    color: 0xed4245,
    name: "⏱️ Time's Up!",
    value: `The correct answer was **${answer}**`,
  };
}

/** The message once the answer is out. */
function renderEnded(round: Round) {
  const { interaction, options, quote, log, unanswered } = round;
  const { color, ...ending } = describeEnding(round);
  const embed = buildEmbed(round, "⏱️ ENDED", color);
  if (interaction.channel) {
    embed.addFields({
      name: "📎 Message Link",
      value: quote.link,
      inline: true,
    });
  }
  if (log.length > 0) {
    embed.addFields({ name: "📋 Guess Log", value: fitGuesses(log) });
  }
  embed.addFields(ending);
  if (unanswered.size > 0) {
    const pending = [...unanswered].map(
      (userId) => `Couldn't tell yet whether <@${userId}>'s guess was saved`,
    );
    embed.addFields({ name: "❓ Pending", value: fitGuesses(pending) });
  }
  const components = buildRows(options, ({ userId, displayName, isCorrect }) =>
    new ButtonBuilder()
      .setCustomId(`whosthat_${userId}_${isCorrect}_disabled`)
      .setLabel(displayName)
      .setStyle(isCorrect ? ButtonStyle.Success : ButtonStyle.Secondary)
      .setDisabled(true),
  );
  return { embeds: [embed], components };
}

// ─── Guessing ─────────────────────────────────────────────────────────

/**
 * The receipt of a player's guess. One that could not be saved never will
 * be, so the next has a receipt of its own; while nobody can tell, the next
 * goes by the same one and finds out.
 */
function guessKey({ interaction, failures }: Round, userId: string) {
  return `guesswho:${interaction.id}:${userId}:${failures.get(userId) ?? 0}`;
}

/**
 * Saves a member's one guess of this round: their points, and gold for a
 * right one. When an earlier answer was lost, the guess that was saved then
 * is the one that comes back. Never rejects.
 */
function saveGuess(
  round: Round,
  { user, member }: ButtonInteraction,
  { userId: guessedUserId, isCorrect }: GuessOption,
): Promise<GoldAttempt<Guess>> {
  const guildId = round.interaction.guildId!;
  const points = isCorrect ? RIGHT_POINTS : WRONG_POINTS;
  return tryOnce<Guess>(guessKey(round, user.id), async (session) => {
    const updated = await getMongoDb()
      .collection("GuessWhoGameScore")
      .findOneAndUpdate(
        { userId: user.id, guildId },
        {
          $inc: { score: points },
          $set: { username: user.username, lastUpdated: new Date() },
        },
        { session, upsert: true, returnDocument: "after" },
      );
    if (isCorrect) {
      await creditGold(session, guildId, {
        userId: user.id,
        amount: GUESSWHO_CORRECT_GOLD,
        reason: "guesswho_correct",
        userInfo: userInfoFromMember(member as GuildMember | null, user),
      });
    }
    return { guessedUserId, isCorrect, score: updated?.score ?? points };
  });
}

function describeGuess(round: Round, userId: string, guess: Guess) {
  const name = nameOf(round, guess.guessedUserId);
  const line = `${round.log.length + 1}. <@${userId}> guessed`;
  if (guess.isCorrect) {
    return `${line} **${name}** ✅ (+${RIGHT_POINTS} → **${guess.score}** pts · 🪙 +${GUESSWHO_CORRECT_GOLD}g)`;
  }
  const roast =
    WRONG_GUESS_ROASTS[Math.floor(Math.random() * WRONG_GUESS_ROASTS.length)];
  return `${line} ~~${name}~~ ❌ (${WRONG_POINTS} → **${guess.score}** pts)\n-# *${roast}*`;
}

function recordGuess(round: Round, userId: string, guess: Guess) {
  round.log.push(describeGuess(round, userId, guess));
  round.guesses.set(userId, guess);
}

/** Saves a guess and shows it. Never rejects. */
async function takeGuess(
  round: Round,
  message: Message,
  collector: InteractionCollector<ButtonInteraction>,
  click: ButtonInteraction,
) {
  // Discord wants its answer within three seconds, however long Mongo takes.
  const deferred = click.deferUpdate().catch(() => {});
  const userId = click.user.id;
  const [, guessedUserId] = click.customId.split("_");
  const option = round.options.find((o) => o.userId === guessedUserId)!;
  const saved = await saveGuess(round, click, option);
  round.unanswered.delete(userId);
  if (!saved.ok) {
    const isUnknown = saved.error === "unknown";
    if (isUnknown) round.unanswered.add(userId);
    else round.failures.set(userId, (round.failures.get(userId) ?? 0) + 1);
    round.claims.delete(userId);
    const problem = `❓ ${isUnknown ? "Can't tell whether your guess was saved" : "Couldn't save your guess"}${collector.ended ? "!" : " — try again!"}`;
    // The click knows that it is answered only once Discord has said so,
    // and the round does not wait for that.
    return void deferred.then(() => replyPrivately(click, problem));
  }
  recordGuess(round, userId, saved);

  if (saved.isCorrect) return collector.stop("correct_answer");
  if (openOptions(round).length === 1) return collector.stop("all_eliminated");
  // The revealed answer must stay when the round has ended meanwhile.
  if (!collector.ended) await message.edit(renderOpen(round)).catch(() => {});
}

/** Asks what became of every guess whose answer was lost. Never rejects. */
async function askForUnanswered(round: Round) {
  await Promise.all(
    [...round.unanswered].map(async (userId) => {
      const saved = await resolveUnanswered<Guess>(guessKey(round, userId));
      if (!saved.ok && saved.error === "unknown") return;
      round.unanswered.delete(userId);
      if (saved.ok) recordGuess(round, userId, saved);
    }),
  );
}

/**
 * Shows the answer on the round's message, or on a new one when Discord
 * takes no more edits of that. Resolves with the message it is on, and
 * rejects while Discord is out of reach.
 */
async function postEnding(round: Round, message: Message): Promise<Message> {
  const { interaction } = round;
  const ended = renderEnded(round);
  try {
    // An archived thread leaves the cache, and nothing in it can be edited
    // until it is back there.
    if (!interaction.channel && interaction.channelId) {
      await interaction.client.channels.fetch(interaction.channelId);
    }
    return await message.edit(ended);
  } catch (error: unknown) {
    if (!isRefusal(error)) throw error;
    const { code } = error as { code?: number };
    if (code === RESTJSONErrorCodes.UnknownMessage) return message;
    console.error(
      "Failed to edit guesswho final embed (token likely expired):",
      code,
    );
  }
  const { channel } = interaction;
  if (!channel || !("send" in channel)) return message;
  // Discord answers a second send of the same nonce with what the first one
  // posted, which may say less than is known by now.
  const isRepeated = round.isPostedAnew;
  round.isPostedAnew = true;
  const anew = { ...ended, nonce: interaction.id, enforceNonce: true };
  try {
    const posted = await channel.send(anew);
    return isRepeated ? await posted.edit(ended) : posted;
  } catch (error: unknown) {
    if (!isRefusal(error)) throw error;
    return message;
  }
}

/**
 * Reveals the answer once every guess was saved or not. One that nobody can
 * tell of yet is said to be pending, and asked for until it is known and
 * the message says so.
 */
async function reveal(round: Round, message: Message) {
  await Promise.all(round.claims.values());
  let ending = message;
  let shownPending: number | undefined;
  await settleGold(`guesses of ${round.interaction.id}`, async () => {
    await askForUnanswered(round);
    const pending = round.unanswered.size;
    if (pending !== shownPending) {
      ending = await postEnding(round, ending);
      shownPending = pending;
    }
    if (pending > 0) throw new Error("some are still unknown");
  });
}

/** Posts a round and lets everyone guess until it ends. */
export async function playRound(
  interaction: ChatInputCommandInteraction,
  quote: Quote,
  options: GuessOption[],
) {
  const round: Round = {
    interaction,
    quote,
    options,
    endsAt: Date.now() + ROUND_MS,
    claims: new Map(),
    failures: new Map(),
    unanswered: new Set(),
    guesses: new Map(),
    log: [],
    isPostedAnew: false,
  };
  const message = await interaction.editReply(renderOpen(round));
  round.endsAt = Date.now() + ROUND_MS;

  const countdown = setInterval(() => {
    if (Date.now() >= round.endsAt) return;
    message.edit(renderOpen(round)).catch((error: unknown) => {
      // 50027 = token expired: no later edit can go through either.
      if ((error as { code?: number }).code === 50027) clearInterval(countdown);
    });
  }, COUNTDOWN_MS);

  const collector = message.createMessageComponentCollector({
    time: ROUND_MS,
  }) as InteractionCollector<ButtonInteraction>;

  collector.on("collect", (click: ButtonInteraction) => {
    if (round.claims.has(click.user.id)) {
      return void replyPrivately(click, "You already made a guess!");
    }
    round.claims.set(
      click.user.id,
      takeGuess(round, message, collector, click),
    );
  });

  collector.on("end", (_collected, reason: string) => {
    clearInterval(countdown);
    if (ROUND_END_REASONS.includes(reason)) void reveal(round, message);
  });
}
