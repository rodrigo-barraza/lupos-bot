import type { Client, Message, PartialMessage, Presence } from "discord.js";
import type { MongoClient } from "mongodb";

import { DISCORD_GUILDS } from "@rodrigo-barraza/utilities-library/taxonomy";

import { mode } from "#root/botMode.ts";
import ActivityGold from "#root/commands/utility/gold/activityGold.ts";
import config from "#root/config.ts";
import { YOUTUBE_BUTTON_ACTIONS } from "#root/constants.ts";
import LogFormatter from "#root/formatters/LogFormatter.ts";
import BotSettingsService from "#root/services/BotSettingsService.ts";
import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import MongoService from "#root/services/MongoService.ts";
import YouTubeService from "#root/services/YouTubeService.ts";
import { isAnswerBy, mentionsBot } from "#root/services/discord/Addressee.ts";
import ArchiveCatchUp from "#root/services/discord/ArchiveCatchUp.ts";
import { luposOnReady } from "#root/services/discord/BotReady.ts";
import ButtonRouter from "#root/services/discord/ButtonRouter.ts";
import { rescrapeChannels } from "#root/services/discord/ChannelRescrape.ts";
import ChannelSessionCache from "#root/services/discord/ChannelSessionCache.ts";
import { loadCommands } from "#root/services/discord/CommandLoader.ts";
import DeletedMessageLogger from "#root/services/discord/DeletedMessageLogger.ts";
import DeletedThreadWatch from "#root/services/discord/DeletedThreadWatch.ts";
import DiscordState from "#root/services/discord/DiscordState.ts";
import { processMessage } from "#root/services/discord/IncomingMessages.ts";
import { luposOnInteractionCreate } from "#root/services/discord/InteractionDispatch.ts";
import LaughOnlyAutoMod from "#root/services/discord/LaughOnlyAutoMod.ts";
import { deleteIfLaugh } from "#root/services/discord/LaughOnlyMessages.ts";
import { forgetLendIfEdited } from "#root/services/discord/LentMessages.ts";
import {
  luposOnGuildMemberAdd,
  luposOnGuildMemberRemove,
  luposOnGuildMemberUpdate,
  luposOnVoiceStateUpdate,
} from "#root/services/discord/MemberEvents.ts";
import { repairUniqueMessageIds } from "#root/services/discord/MessageIdIndex.ts";
import {
  luposOnReadyDeleteNewAccounts,
  luposOnReadyPurgeYoungAccounts,
  luposOnReadySweepForbiddenCombo,
} from "#root/services/discord/ModerationSweeps.ts";
import { luposOnChannelCreate } from "#root/services/discord/OnboardingDefaults.ts";
import PresenceTracker from "#root/services/discord/PresenceTracker.ts";
import ReactionHighlights from "#root/services/discord/ReactionHighlights.ts";
import { noteMessageChanged } from "#root/services/discord/TurnSteering.ts";
import utilities from "#root/utilities.ts";
import DiscordWrapper from "#root/wrappers/DiscordWrapper.ts";

async function luposOnReadyReports(client: Client) {
  utilities.consoleLog("<", "luposOnReadyReports");
  utilities.consoleLog(
    "=",
    `Logged in as ${DiscordUtilityService.getBotName(client)}`,
  );
  DiscordUtilityService.displayAllChannelActivity(client);
  utilities.consoleLog(">", "luposOnReadyReports");
}

async function luposOnReadyCloneMessages(
  client: Client,
  { localMongo }: { localMongo: MongoClient },
) {
  await DiscordUtilityService.fetchAndSaveAllServerMessages(
    client,
    localMongo,
    DISCORD_GUILDS.whitemane,
  );

  // Backfill media archive for Lupos messages with Discord CDN URLs
  await DiscordUtilityService.backfillMediaArchive(client, localMongo, {
    authorIds: ["1198099566088699904"],
    guildId: DISCORD_GUILDS.whitemane,
  });
}

async function luposOnReadyDeleteDuplicateMessages(
  client: Client,
  { localMongo }: { localMongo: MongoClient },
) {
  await repairUniqueMessageIds(localMongo);
}

async function luposOnMessageCreate(
  client: Client,
  {
    mongo,
    localMongo,
  }: {
    mongo: MongoClient;
    localMongo: MongoClient;
  },
  message: Message,
) {
  await processMessage(client, { mongo, localMongo }, message, "CREATE");
}

async function luposOnMessageCreateCloneMessage(
  client: Client,
  {
    _mongo,
    localMongo,
  }: {
    _mongo: MongoClient;
    localMongo: MongoClient;
  },
  message: Message,
) {
  await DiscordUtilityService.saveMessageToMongo(message, localMongo);
}

/** Silent chat-activity gold — atomically guarded inside, so it's safe
 * even though default mode registers two messageCreate listener sets. */
async function luposOnChatActivityGold(
  _client: Client,
  _mongoClients: unknown,
  message: Message,
) {
  await ActivityGold.handleChatMessage(message);
}

async function luposOnMessageUpdateCloneMessage(
  client: Client,
  {
    _mongo,
    localMongo,
  }: {
    _mongo: MongoClient;
    localMongo: MongoClient;
  },
  oldMessage: Message | PartialMessage,
  newMessage: Message | PartialMessage,
) {
  await DiscordUtilityService.updateMessageInMongo(newMessage, localMongo);
}

/** Whether the update only pinned or unpinned the message. */
function isPinChange(
  oldMessage: Message | PartialMessage,
  newMessage: Message | PartialMessage,
): boolean {
  return (
    !oldMessage.partial &&
    !newMessage.partial &&
    oldMessage.pinned !== newMessage.pinned &&
    oldMessage.editedTimestamp === newMessage.editedTimestamp
  );
}

async function luposOnMessageUpdate(
  client: Client,
  {
    mongo,
    localMongo,
  }: {
    mongo: MongoClient;
    localMongo: MongoClient;
  },
  oldMessage: Message | PartialMessage,
  newMessage: Message | PartialMessage,
) {
  // Pinning changes none of the words: the session that pinned it stands.
  if (isPinChange(oldMessage, newMessage)) return;

  // An edit inside a frozen piggyback session makes its bytes stale —
  // drop the session so the next trigger rebuilds from live history.
  ChannelSessionCache.invalidateIfContains(
    newMessage.channel.id,
    newMessage.id,
  );
  // …and a running turn that quotes it must not freeze its old words.
  noteMessageChanged(newMessage.channel.id, newMessage.id);
  // An edit makes the copy someone showed him ("Show Lupos") stale.
  forgetLendIfEdited(newMessage.id, newMessage.editedTimestamp ?? null);

  // Editing a message down to a laugh is a way round the laugh-only rule,
  // so a listed member's edits are checked too (the update event can be
  // partial — fetch the full message before reading its content). AutoMod
  // checks edits as well, so LaughOnlyAutoMod covers them while the
  // content is withheld.
  if (
    newMessage.guildId &&
    !newMessage.author?.bot &&
    BotSettingsService.get("USER_IDS_LAUGH_ONLY_DELETED").includes(
      newMessage.author?.id ?? "",
    )
  ) {
    const fullMessage = newMessage.partial
      ? await newMessage.fetch().catch(() => null)
      : (newMessage as Message);
    if (fullMessage && (await deleteIfLaugh(fullMessage))) return;
  }

  // Process if its author just edited the message to mention the bot
  // (never one already taken for a reply — see DiscordState.isEditANewMention)
  if (
    DiscordState.isEditANewMention(
      newMessage.id,
      mentionsBot(newMessage, client.user!),
      mentionsBot(oldMessage, client.user!),
      newMessage.editedTimestamp ?? null,
    )
  ) {
    // Skip if the bot already replied to this message
    const fetchedMessages = await DiscordUtilityService.fetchMessages(
      client,
      newMessage.channel.id,
      {
        limit: 100,
        after: newMessage.id,
      },
    );
    if (!fetchedMessages) return;
    const futureMessages = fetchedMessages.filter((message: Message) =>
      isAnswerBy(message, client.user!.id, newMessage.id),
    );
    if (futureMessages.size) return;
    await processMessage(
      client,
      { mongo, localMongo },
      newMessage as Message,
      "UPDATE",
    );
  } else {
    return;
  }
}

// Whenever a message is deleted in WHITEMANE, post it in the deleted-message channel
// ── Delegated to DeletedMessageLogger ───────────────────────────
async function luposOnMessageDelete(
  client: Client,
  mongo: MongoClient,
  message: Message,
) {
  // handleMessageDelete forgets it in this process first (sessions, turns,
  // queued replies, right-click asks, lent copies), then archives it.
  return DeletedMessageLogger.handleMessageDelete(client, mongo, message);
}

// ─── Button handlers (registered with ButtonRouter below) ───────

async function handleYouTubeButton(
  _client: Client,
  interaction: import("discord.js").ButtonInteraction,
) {
  const youtubeAction =
    YOUTUBE_BUTTON_ACTIONS[
      interaction.customId as keyof typeof YOUTUBE_BUTTON_ACTIONS
    ];
  if (!youtubeAction) return;
  const reply = await interaction.deferReply();
  (YouTubeService as unknown as Record<string, (...args: unknown[]) => void>)[
    youtubeAction.method
  ](...youtubeAction.args);
  await reply.delete();
}

for (const youtubeButtonId of Object.keys(YOUTUBE_BUTTON_ACTIONS)) {
  ButtonRouter.register(youtubeButtonId, handleYouTubeButton);
}

// ── Delegated to PresenceTracker ────────────────────────────────
async function luposOnPresenceUpdate(
  client: Client,
  oldPresence: Presence | null,
  newPresence: Presence,
) {
  return PresenceTracker.handlePresenceUpdate(client, oldPresence, newPresence);
}

type TaskHandler = (...args: unknown[]) => void;

/**
 * Connects a one-off mode to Mongo and has `onReady` run once the bot is in.
 * Its other handlers are registered before `logInForTask`.
 */
async function prepareTask(
  onReady: TaskHandler,
  settings: Record<string, unknown> = {},
) {
  const localMongo = await MongoService.createClient(
    "local",
    config.DATABASE_URL as string,
  );
  const luposClient = DiscordWrapper.createClient("lupos");
  DiscordUtilityService.onEventClientReady(
    luposClient,
    { mongo: localMongo, localMongo, ...settings },
    onReady,
  );
  return { luposClient, localMongo };
}

/** Log a one-off mode in once its handlers stand, or fail the mode. */
const logInForTask = () =>
  DiscordWrapper.loginOrThrow("lupos", config.LUPOS_TOKEN as string);

/** Register what this process listens to, in the order it is to be told. */
function registerBotEvents(luposClient: Client, mongo: MongoClient) {
  const localMongo = mongo;
  // ─── Data-driven event registration ─────────────────────────────
  // Each entry: [registrationMethod, ...args]
  // "mongoBoth" = { mongo, localMongo }, "mongo" = mongo only, "none" = no db arg
  const cloneEvents: [string, ...unknown[]][] = [
    [
      "onEventMessageCreate",
      { mongo, localMongo },
      luposOnMessageCreateCloneMessage,
    ],
    [
      "onEventMessageUpdate",
      { mongo, localMongo },
      luposOnMessageUpdateCloneMessage,
    ],
    // Rides the clone set so it runs in "services" and "default" modes
    // (one process only — the atomic day-doc guard covers the rest).
    ["onEventMessageCreate", { mongo, localMongo }, luposOnChatActivityGold],
  ];
  const messageEvents: [string, ...unknown[]][] = [
    ["onEventMessageCreate", { mongo, localMongo }, luposOnMessageCreate],
    ["onEventMessageUpdate", { mongo, localMongo }, luposOnMessageUpdate],
  ];
  const guildEvents: [string, ...unknown[]][] = [
    ["onEventGuildMemberAdd", mongo, luposOnGuildMemberAdd],
    ["onEventGuildMemberUpdate", mongo, luposOnGuildMemberUpdate],
    ["onEventChannelCreate", luposOnChannelCreate],
    // Same process as LaughOnlyAutoMod.start in luposOnReady.
    ["onEventAutoModerationActionExecution", LaughOnlyAutoMod.onExecution],
  ];
  const interactionEvents: [string, ...unknown[]][] = [
    ["onEventsOf", mongo, ReactionHighlights],
    ["onEventsOf", mongo, DeletedThreadWatch],
    ["onEventInteractionCreate", mongo, luposOnInteractionCreate],
    ["onEventMessageDelete", mongo, luposOnMessageDelete],
    ["onEventPresenceUpdate", luposOnPresenceUpdate],
    ["onEventGuildMemberRemove", mongo, luposOnGuildMemberRemove],
    ["onEventVoiceStateUpdate", mongo, luposOnVoiceStateUpdate],
  ];

  // The message process holds the reply queue, the running turns and the
  // channel sessions: it must hear every delete (one message or a purge)
  // to forget what it holds, while the archive stays the other's.
  messageEvents.push(["onEventMessageDeleteForget"]);
  const EVENT_REGISTRATIONS: Record<string, [string, ...unknown[]][]> = {
    services: [...cloneEvents, ...guildEvents, ...interactionEvents],
    messages: [...messageEvents],
    default: [
      ...cloneEvents,
      ...guildEvents,
      ...messageEvents,
      ...interactionEvents,
    ],
  };

  const eventsToRegister =
    EVENT_REGISTRATIONS[mode ?? "default"] ?? EVENT_REGISTRATIONS.default;
  for (const [method, ...args] of eventsToRegister) {
    (DiscordUtilityService as Record<string, (...args: unknown[]) => void>)[
      method
    ](luposClient, ...args);
  }
}

const DiscordService = {
  // LUPOS
  async initializeBotLupos() {
    // Logged in last, below: a failed start then never reached Discord, and
    // no event can arrive before its handler.
    const token = config.LUPOS_TOKEN as string;
    const luposClient = DiscordWrapper.createClient("lupos");
    // Initialize MongoDB client
    const mongo = await MongoService.createClient(
      "local",
      config.DATABASE_URL as string,
    );
    const localMongo = mongo;
    // Moderation lists live in Mongo (seeded from env on first boot)
    await BotSettingsService.initialize();
    if (mode !== "messages") await ArchiveCatchUp.prepare(mongo);
    DiscordUtilityService.onEventClientReady(
      luposClient,
      { mongo, localMongo },
      luposOnReady as (...args: unknown[]) => void,
    );
    registerBotEvents(luposClient, mongo);

    // Log readiness for message-processing modes
    if (mode !== "services") {
      console.log(...LogFormatter.readyToProcessMessages());
      console.log(...LogFormatter.readyToProcessMessageUpdates());
    }

    await loadCommands(luposClient);
    DiscordWrapper.login("lupos", token);
  },
  async cloneMessages() {
    const { luposClient, localMongo } = await prepareTask(
      luposOnReadyCloneMessages as TaskHandler,
    );
    // Also handle deletes during scraping
    DiscordUtilityService.onEventMessageDelete(
      luposClient,
      localMongo,
      luposOnMessageDelete as (...args: unknown[]) => void,
    );
    await logInForTask();
  },
  async rescrapeChannels({
    channelIds,
    guildIds,
    dateLimit,
  }: Record<string, unknown> = {}) {
    const { luposClient, localMongo } = await prepareTask(
      rescrapeChannels as TaskHandler,
      { channelIds, guildIds, dateLimit },
    );
    // Register clone handlers so live messages aren't dropped when
    // Discord load-balances gateway events across the two sessions.
    DiscordUtilityService.onEventMessageCreate(
      luposClient,
      { mongo: localMongo, localMongo },
      luposOnMessageCreateCloneMessage as (...args: unknown[]) => void,
    );
    DiscordUtilityService.onEventMessageUpdate(
      luposClient,
      { mongo: localMongo, localMongo },
      luposOnMessageUpdateCloneMessage as (...args: unknown[]) => void,
    );
    DiscordUtilityService.onEventMessageDelete(
      luposClient,
      localMongo,
      luposOnMessageDelete as (...args: unknown[]) => void,
    );
    await logInForTask();
  },
  async deleteDuplicateMessages() {
    await prepareTask(luposOnReadyDeleteDuplicateMessages as TaskHandler);
    await logInForTask();
  },
  async deleteNewAccounts() {
    const luposClient = DiscordWrapper.createClient("lupos");
    DiscordUtilityService.onEventClientReady(
      luposClient,
      {},
      luposOnReadyDeleteNewAccounts as (...args: unknown[]) => void,
    );
    await logInForTask();
  },
  async purgeYoungAccounts({ confirm = false }: { confirm?: boolean } = {}) {
    const luposClient = DiscordWrapper.createClient("lupos");
    // Live purge only when the CLI explicitly passed confirm=true;
    // everything else (including boot-time invocations) stays dry-run.
    DiscordUtilityService.onEventClientReady(
      luposClient,
      { dryRun: !confirm },
      luposOnReadyPurgeYoungAccounts as (...args: unknown[]) => void,
    );
    await logInForTask();
  },
  async sweepForbiddenCombo({
    confirm = false,
    onlyTheseRoles = true,
  }: { confirm?: boolean; onlyTheseRoles?: boolean } = {}) {
    const luposClient = DiscordWrapper.createClient("lupos");
    // Live sweep only when the CLI explicitly passed confirm=true.
    DiscordUtilityService.onEventClientReady(
      luposClient,
      { dryRun: !confirm, onlyTheseRoles },
      luposOnReadySweepForbiddenCombo as (...args: unknown[]) => void,
    );
    await logInForTask();
  },
  async initializeBotLuposReports() {
    // Create the Mongo client first — reports mode boots standalone, so no
    // other initializer has registered "local" yet.
    await MongoService.createClient("local", config.DATABASE_URL as string);
    const mongo = MongoService.getClient("local") as MongoClient;
    const luposClient = DiscordWrapper.createClient("lupos");
    DiscordUtilityService.onEventClientReady(
      luposClient,
      { mongo, localMongo: mongo },
      luposOnReadyReports as (...args: unknown[]) => void,
    );
    await logInForTask();
  },
};

export default DiscordService;
