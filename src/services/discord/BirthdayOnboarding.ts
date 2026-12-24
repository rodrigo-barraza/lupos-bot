// ============================================================
// BirthdayOnboarding — DM month-picker for new members
// ============================================================
// When a new member finishes onboarding in the primary guild, Lupos
// DMs them a one-time prompt with a menu of months, noted in the
// "WelcomeMessages" collection so nobody ever gets it twice; so is a
// "No thanks". Their
// pick is stored in the "UserBirthdays" Mongo collection (keyed by Discord user id)
// and BirthdayJob unions it with the hardcoded birthdays array to
// assign the birthday role each month. Users can change their
// answer anytime by picking a different month — the handler
// simply upserts and re-renders. This is the ONLY DM surface the
// bot has: conversational DMs are ignored in processMessage.
// ============================================================

import {
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  GuildMemberFlags,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
} from "discord.js";
import type {
  ButtonInteraction,
  Client,
  Guild,
  GuildMember,
  StringSelectMenuInteraction,
} from "discord.js";

import config from "#root/config.ts";
import { MONGO_DB_NAME } from "#root/constants.ts";
import MongoService from "#root/services/MongoService.ts";
import { fetchMember } from "#root/services/discord/AgentActionGuards.ts";
import ButtonRouter from "#root/services/discord/ButtonRouter.ts";
import { isDuplicateKeyError } from "#root/utilities/MongoErrors.ts";
import TemporalHelpers from "#root/utilities/TemporalHelpers.ts";

export const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** The month buttons of the messages sent before there was a menu. */
export const BIRTHDAY_BUTTON_PREFIX = "birthday-month-";
export const BIRTHDAY_MENU_ID = "birthday-pick";
export const BIRTHDAY_DECLINE_ID = "birthday-no-thanks";
const COLLECTION_NAME = "UserBirthdays";
const WELCOME_COLLECTION_NAME = "WelcomeMessages";

/** How long after joining a member still counts as new. */
const NEW_MEMBER_MS = 24 * 60 * 60 * 1000;

const GOLD = 0xf1c40f;

// Discord API error: "Cannot send messages to this user" (DMs closed)
const ERROR_CODE_DMS_CLOSED = 50007;
// MongoDB: a document with that _id exists

export interface UserBirthdayDocument {
  userId: string;
  username: string;
  month: string;
  monthNumber: number; // 1-12
  updatedAt: Date;
}

/** Who has been sent the welcome DM; `_id` is the Discord user id. */
interface WelcomeMessageDocument {
  _id: string;
  sentAt: Date;
  /** When they said they would rather not tell their month. */
  declinedAt?: Date;
}

function getCollection() {
  return MongoService.getDb("local").collection<UserBirthdayDocument>(
    COLLECTION_NAME,
  );
}

function getWelcomeCollection() {
  return MongoService.getDb("local").collection<WelcomeMessageDocument>(
    WELCOME_COLLECTION_NAME,
  );
}

/** The month (1-12) being celebrated, in the bot's timezone. */
export function currentBirthdayMonth(): number {
  return TemporalHelpers.fromMillis(Date.now()).month;
}

function hasFlag(member: GuildMember, flag: GuildMemberFlags): boolean {
  return ((member.flags?.bitfield ?? 0) & flag) !== 0;
}

function hasCompletedOnboarding(member: GuildMember): boolean {
  return hasFlag(member, GuildMemberFlags.CompletedOnboarding);
}

function joinedRecently(member: GuildMember): boolean {
  return Date.now() - (member.joinedTimestamp ?? 0) < NEW_MEMBER_MS;
}

/**
 * Whether this member update is the member completing onboarding. For a
 * member discord.js had not seen, the "before" copy is blank rather than
 * un-onboarded, so any change to a long-time member looks like it; only a
 * recent join makes that reading true.
 */
function hasJustFinishedOnboarding(
  oldMember: GuildMember,
  newMember: GuildMember,
): boolean {
  if (!hasCompletedOnboarding(newMember)) return false;
  if (oldMember.partial) return joinedRecently(newMember);
  return !hasCompletedOnboarding(oldMember);
}

/**
 * Note that the welcome DM goes to this member; false when it already did.
 * Noted before sending, so no failure in between can lead to a second one.
 */
async function claimWelcome(userId: string): Promise<boolean> {
  try {
    await getWelcomeCollection().insertOne({ _id: userId, sentAt: new Date() });
    return true;
  } catch (error: unknown) {
    if (isDuplicateKeyError(error)) {
      return false;
    }
    throw error;
  }
}

/**
 * Where a newcomer can say hello: the channel Discord greets them in, unless
 * it is one where they cannot write; then the server.
 */
function helloUrl(
  guild: Guild | undefined,
  member: GuildMember | null,
): string {
  const server = `https://discord.com/channels/${guild?.id ?? config.GUILD_ID_PRIMARY}`;
  const greeting = guild?.systemChannel;
  const isOpen =
    member &&
    greeting
      ?.permissionsFor(member)
      .has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages]);
  return greeting && isOpen ? `${server}/${greeting.id}` : server;
}

type Answer = { monthNumber: number } | "declined" | null;

/** What the message says once it is answered; the question until then. */
function describeAnswer(answer: Answer): { title: string; text: string } {
  if (answer === null) {
    return {
      title: "What month is your birthday?",
      text: "You wear the 🎂 birthday role for that whole month. Just the month, no day or year.",
    };
  }
  if (answer === "declined") {
    return {
      title: "No birthday, then",
      text: "I won't ask again. The menu stays here if you change your mind.",
    };
  }
  const month = MONTHS[answer.monthNumber - 1];
  return {
    title: `🎂 ${month}, got it`,
    text: `You wear the birthday role all through ${month}. Wrong month? Pick another one.`,
  };
}

/**
 * The welcome message as it stands after `answer`, to this member, or to
 * someone who left the server.
 */
export function buildWelcome(
  guild: Guild | undefined,
  member: GuildMember | null,
  answer: Answer = null,
) {
  const { title, text } = describeAnswer(answer);
  const picked = typeof answer === "object" ? answer?.monthNumber : undefined;
  const embed = new EmbedBuilder()
    .setColor(GOLD)
    .setTitle(`Welcome to ${guild?.name ?? "Classic Whitemane"}`)
    .setDescription(
      "I'm **Lupos**, the wolf who prowls these scarlet halls. Talk to me in the server. I don't reply here.",
    )
    .setThumbnail(guild?.iconURL({ size: 256 }) ?? null)
    .addFields({ name: title, value: text });

  const menu = new StringSelectMenuBuilder()
    .setCustomId(BIRTHDAY_MENU_ID)
    .setPlaceholder("Pick your month")
    .addOptions(
      MONTHS.map((label, index) => ({
        label,
        value: String(index + 1),
        default: index + 1 === picked,
      })),
    );
  const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setLabel("Say hello in the server")
      .setStyle(ButtonStyle.Link)
      .setURL(helloUrl(guild, member)),
  );
  if (answer === null) {
    buttons.addComponents(
      new ButtonBuilder()
        .setLabel("No thanks")
        .setCustomId(BIRTHDAY_DECLINE_ID)
        .setStyle(ButtonStyle.Secondary),
    );
  }
  return {
    embeds: [embed],
    components: [
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu),
      buttons,
    ],
  };
}

const primaryGuild = (client: Client) =>
  client.guilds.cache.get(config.GUILD_ID_PRIMARY ?? "");

/**
 * Immediately add/remove the birthday role after a pick so the user
 * doesn't wait up to 24h for BirthdayJob's next sweep.
 */
async function syncBirthdayRole(
  client: Client,
  userId: string,
  monthNumber: number,
) {
  const guildId = config.GUILD_ID_PRIMARY;
  const roleId = config.ROLE_ID_BIRTHDAY_MONTH;
  if (!guildId || !roleId) return;
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return;
  const member = await guild.members.fetch(userId).catch(() => null);
  if (!member) return;

  const isCurrentMonth = monthNumber === currentBirthdayMonth();
  try {
    if (isCurrentMonth) {
      await member.roles.add(roleId);
    } else if (member.roles.cache.has(roleId)) {
      await member.roles.remove(roleId);
    }
  } catch (error: unknown) {
    console.error(
      `❌ [BirthdayOnboarding] Failed to sync birthday role for ${member.user.username}:`,
      error,
    );
  }
}

const BirthdayOnboarding = {
  isFinished: hasCompletedOnboarding,
  hasJustFinished: hasJustFinishedOnboarding,

  /**
   * Role re-sync only, no DM — used on guildMemberAdd so rejoining
   * members who already picked a month get their birthday role back
   * even if they stall in onboarding. The DM prompt itself is sent
   * by sendBirthdayPrompt once onboarding completes.
   */
  async syncExistingBirthday(client: Client, member: GuildMember) {
    const functionName = "syncExistingBirthday";
    if (member.user.bot) return;

    let existing: UserBirthdayDocument | null;
    try {
      existing = await getCollection().findOne({ userId: member.id });
    } catch (error: unknown) {
      console.error(
        `❌ [${functionName}] Mongo lookup failed for ${member.user.username}:`,
        error,
      );
      return;
    }

    if (existing) {
      await syncBirthdayRole(client, member.id, existing.monthNumber);
    }
  },

  /**
   * DM a new member the birthday month picker once they complete
   * onboarding, once ever. Skips bots, members who already answered,
   * anyone who did not just join for the first time, and users with DMs
   * closed.
   */
  async sendBirthdayPrompt(client: Client, member: GuildMember) {
    const functionName = "sendBirthdayPrompt";
    if (member.user.bot) return;

    let existing: UserBirthdayDocument | null;
    try {
      existing = await getCollection().findOne({ userId: member.id });
    } catch (error: unknown) {
      console.error(
        `❌ [${functionName}] Mongo lookup failed for ${member.user.username}:`,
        error,
      );
      return;
    }

    // Rejoining member who already told us — just re-sync the role.
    if (existing) {
      await syncBirthdayRole(client, member.id, existing.monthNumber);
      return;
    }

    if (
      !joinedRecently(member) ||
      hasFlag(member, GuildMemberFlags.DidRejoin)
    ) {
      return;
    }
    try {
      if (!(await claimWelcome(member.id))) return;
    } catch (error: unknown) {
      console.error(
        `❌ [${functionName}] Could not note the welcome DM for ${member.user.username} — not sending it:`,
        error,
      );
      return;
    }

    try {
      await member.send(buildWelcome(primaryGuild(client), member));
      console.log(
        `🎂 [${functionName}] Sent birthday onboarding DM to ${member.user.username}`,
      );
    } catch (error: unknown) {
      const code = (error as { code?: number }).code;
      if (code === ERROR_CODE_DMS_CLOSED) {
        console.log(
          `🎂 [${functionName}] ${member.user.username} has DMs closed — skipping birthday prompt`,
        );
      } else {
        console.error(
          `❌ [${functionName}] Failed to DM ${member.user.username}:`,
          error,
        );
      }
    }
  },

  /**
   * Read all stored birthdays for a month (1-12). Used by
   * BirthdayJob to union with the hardcoded birthdays array.
   */
  async getUserIdsForMonth(
    mongo: import("mongodb").MongoClient,
    monthNumber: number,
  ): Promise<string[]> {
    const documents = await mongo
      .db(MONGO_DB_NAME)
      .collection<UserBirthdayDocument>(COLLECTION_NAME)
      .find({ monthNumber })
      .toArray();
    return documents.map((document) => document.userId);
  },
};

/** Puts their answer in the message they gave it on. */
async function showAnswer(
  client: Client,
  interaction: ButtonInteraction | StringSelectMenuInteraction,
  answer: Answer,
) {
  const guild = primaryGuild(client);
  const member = guild ? await fetchMember(guild, interaction.user.id) : null;
  await interaction.update(buildWelcome(guild, member, answer));
}

/** Keeps the month they picked, from the menu or from an older button. */
async function saveMonth(
  client: Client,
  interaction: ButtonInteraction | StringSelectMenuInteraction,
  monthNumber: number,
) {
  const functionName = "saveMonth";
  if (!Number.isInteger(monthNumber) || monthNumber < 1 || monthNumber > 12) {
    return;
  }
  const month = MONTHS[monthNumber - 1];

  try {
    await getCollection().updateOne(
      { userId: interaction.user.id },
      {
        $set: {
          userId: interaction.user.id,
          username: interaction.user.username,
          month,
          monthNumber,
          updatedAt: new Date(),
        },
      },
      { upsert: true },
    );
  } catch (error: unknown) {
    console.error(
      `❌ [${functionName}] Failed to save birthday for ${interaction.user.username}:`,
      error,
    );
    await interaction
      .reply({
        content: "Something went wrong saving your pick — try again in a bit!",
        ephemeral: true,
      })
      .catch(() => {});
    return;
  }

  console.log(
    `🎂 [${functionName}] ${interaction.user.username} set birthday month to ${month}`,
  );

  await syncBirthdayRole(client, interaction.user.id, monthNumber);

  await showAnswer(client, interaction, { monthNumber });
}

/** They would rather not say: noted, and the question goes. */
async function decline(client: Client, interaction: ButtonInteraction) {
  await getWelcomeCollection()
    .updateOne(
      { _id: interaction.user.id },
      {
        $set: { declinedAt: new Date() },
        $setOnInsert: { sentAt: new Date() },
      },
      { upsert: true },
    )
    .catch((error: unknown) =>
      // The welcome itself is on file, and that alone keeps it from
      // being sent again.
      console.warn("[BirthdayOnboarding] Could not note a no:", error),
    );
  await showAnswer(client, interaction, "declined");
}

ButtonRouter.register(BIRTHDAY_BUTTON_PREFIX, (client, interaction) =>
  saveMonth(
    client,
    interaction,
    Number(interaction.customId.slice(BIRTHDAY_BUTTON_PREFIX.length)),
  ),
);
ButtonRouter.register<StringSelectMenuInteraction>(
  BIRTHDAY_MENU_ID,
  (client, interaction) =>
    saveMonth(client, interaction, Number(interaction.values[0])),
);
ButtonRouter.register(BIRTHDAY_DECLINE_ID, decline);

export default BirthdayOnboarding;
