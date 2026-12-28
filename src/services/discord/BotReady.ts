// ============================================================
// BotReady: what a bot that just logged in sets going
// ============================================================
// One process keeps the sweeps and the jobs, and another may read the
// messages; the countdowns on the guild icons run in every one.
// ============================================================

import type { Client, Collection, Guild } from "discord.js";
import type { MongoClient } from "mongodb";

import { mode } from "#root/botMode.ts";
import ActivityGold from "#root/commands/utility/gold/activityGold.ts";
import { startGoldRecovery } from "#root/commands/utility/gold/recovery.ts";
import config from "#root/config.ts";
import { APRIL_FOOLS_MODE, MONGO_DB_NAME } from "#root/constants.ts";
import LogFormatter from "#root/formatters/LogFormatter.ts";
import EventReactJob from "#root/jobs/event-driven/ReactJob.ts";
import ActivityRoleAssignmentJob from "#root/jobs/scheduled/ActivityRoleAssignmentJob.ts";
import BirthdayJob from "#root/jobs/scheduled/BirthdayJob.ts";
import CountdownIconJob from "#root/jobs/scheduled/CountdownIconJob.ts";
import PermanentTimeOutJob from "#root/jobs/scheduled/PermanentTimeOutJob.ts";
import RandomTagJob from "#root/jobs/scheduled/RandomTagJob.ts";
import ServerIconJob from "#root/jobs/scheduled/ServerIconJob.ts";
import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import ArchiveCatchUp from "#root/services/discord/ArchiveCatchUp.ts";
import { ensureBotIndexes } from "#root/services/discord/DatabaseIndexes.ts";
import LaughOnlyAutoMod from "#root/services/discord/LaughOnlyAutoMod.ts";
import {
  luposOnReadyDeleteNewAccounts,
  revokeRoleFromAllMembers,
} from "#root/services/discord/ModerationSweeps.ts";
// Importing RolePicker also registers its "pick-role-" button handler
// with ButtonRouter at module load.
import { generateRolesEmbedMessage } from "#root/services/discord/RolePicker.ts";

/**
 * Start one job or boot step in the background. Its failure, now or later,
 * is logged under its name and never reaches the ones started after it.
 */
function startIndependently(name: string, start: () => unknown) {
  const started = (async () => {
    await start();
  })();
  started.catch((error: unknown) =>
    console.error(`❌ [DiscordService] ${name} failed to start:`, error),
  );
}

async function consoleLogAllGuilds(client: Client) {
  const guilds = DiscordUtilityService.getAllGuilds(
    client,
  ) as unknown as Collection<string, Guild>;
  console.log(...LogFormatter.displayAllGuilds(guilds));
}

/**
 * Warm up the Discord REST connection pool — the first REST call after
 * gateway connect can stall on DNS/TLS in Docker (Synology bridge network).
 * Issuing a lightweight call here primes the pool so sendTyping() doesn't hang.
 */
async function warmUpRestPool(client: Client) {
  try {
    if (client.application) {
      await client.application.fetch();
      console.log("🔌 [DiscordService] REST connection pool warmed up");
    }
  } catch (error: unknown) {
    console.warn(
      `⚠️ [DiscordService] REST warmup failed: ${(error as Error).message}`,
    );
  }
}

/** Say in his presence that he is under maintenance. */
function showMaintenance(client: Client) {
  if (client.user) {
    client.user.setPresence({
      activities: [{ name: "🚧 Under maintenance 🚧", type: 4 }],
      status: "idle",
    });
  }
  console.log(
    "🚧 Lupos is under maintenance — skipping normal initialization.",
  );
}

/**
 * Boot sweeps (config-gated, default OFF). These used to run
 * unconditionally on every `services` boot. They are destructive (mass kick
 * / bulk role strip), so they now fail safe and must be explicitly opted
 * into via env flags set to the literal "true".
 */
function startBootSweeps(client: Client) {
  if (config.ENABLE_BOOT_ACCOUNT_SWEEP) {
    // Sweep existing members: kick accounts < 4 weeks old that joined while bot was offline
    startIndependently("Boot account sweep", () =>
      luposOnReadyDeleteNewAccounts(client),
    );
  } else {
    console.log(
      "⏭️ [luposOnReady] Boot account sweep skipped — set ENABLE_BOOT_ACCOUNT_SWEEP=true to enable.",
    );
  }

  if (config.ENABLE_BOOT_ROLE_REVOKE) {
    // Bulk role revocation — strip target role from all members in the specified guild
    startIndependently("Boot role revoke", () =>
      revokeRoleFromAllMembers(client),
    );
  } else {
    console.log(
      "⏭️ [luposOnReady] Boot role revoke skipped — set ENABLE_BOOT_ROLE_REVOKE=true to enable.",
    );
  }
}

/** The roles for whoever writes and reacts most, where they are configured. */
function startActivityRoles(client: Client, mongo: MongoClient) {
  if (
    config.CHANNEL_ID_POLITICS &&
    config.ROLE_ID_YAPPER &&
    config.ROLE_ID_REACTOR
  ) {
    const activityRoles = {
      client,
      mongo,
      primaryChannelId: config.CHANNEL_ID_POLITICS as string,
      roleIdYapper: config.ROLE_ID_YAPPER,
      roleIdReactor: config.ROLE_ID_REACTOR,
      periodMinutes: 60,
      intervalMinutes: 1,
    };
    startIndependently("ActivityRoleAssignmentJob", () =>
      ActivityRoleAssignmentJob.startJob(activityRoles),
    );
  }
}

/** What one process does for all: role picker, sweeps, jobs. */
function startSharedWork(client: Client, mongo: MongoClient) {
  startIndependently("Archive catch-up", () =>
    ArchiveCatchUp.start(client, mongo),
  );
  startIndependently("Role picker refresh", () =>
    generateRolesEmbedMessage(client),
  );
  startBootSweeps(client);

  if (config.ROLE_ID_BIRTHDAY_MONTH) {
    startIndependently("BirthdayJob", () =>
      BirthdayJob.startJob(client, mongo),
    );
  }

  // Agent reminders (schedule_discord_reminder) — delivered from Mongo
  // every 30s; one process only, like the other scheduled jobs.
  startIndependently("RemindersJob", async () => {
    const { default: RemindersJob } =
      await import("#root/jobs/scheduled/RemindersJob.ts");
    return RemindersJob.startJob(client);
  });

  // How he pictures the members: tidied and developed once a night.
  startIndependently("LooksJob", async () => {
    const { default: LooksJob } =
      await import("#root/jobs/scheduled/LooksJob.ts");
    return LooksJob.startJob(client);
  });

  if (config.EMOJI_ID_FLAG && config.ROLE_ID_FLAG) {
    startIndependently("ReactJob", () => EventReactJob.startJob(client));
  }

  startIndependently("PermanentTimeOutJob", () =>
    PermanentTimeOutJob.startJob(client),
  );

  // The laugh-only rule while message content is withheld: an AutoMod
  // rule finds the laughs, the execution handler deletes them.
  startIndependently("LaughOnlyAutoMod", () => LaughOnlyAutoMod.start(client));

  // Silent voice-presence gold (1g/min with ≥2 humans, capped daily)
  startIndependently("Voice gold sweep", () =>
    ActivityGold.startVoiceGoldSweep(client),
  );

  startActivityRoles(client, mongo);
}

/** What only a process that does nothing but read messages does. */
async function startMessageWork(client: Client) {
  // Reset bot nickname to "Lupos" in specific guild on startup
  try {
    const targetGuild = client.guilds.cache.get(
      config.GUILD_ID_GROBBULUS as string,
    );
    if (targetGuild) {
      const botMember = await targetGuild.members.fetch(client.user!.id);
      if (botMember) {
        await botMember.setNickname("Lupos");
        console.log(
          `Bot nickname reset to "Lupos" in guild ${targetGuild.name}`,
        );
      }
    }
  } catch (error: unknown) {
    console.error("Failed to reset bot nickname on startup:", error);
  }

  // April Fools: Random tag job
  if (APRIL_FOOLS_MODE) {
    startIndependently("RandomTagJob", () =>
      RandomTagJob.startJob({
        client,
        guildId: config.GUILD_ID_PRIMARY as string,
        channelId: config.CHANNEL_ID_POLITICS as string,
      }),
    );

    // April Fools: Server icon rotation
    startIndependently("ServerIconJob", () =>
      ServerIconJob.startJob({
        client,
        guildId: config.GUILD_ID_PRIMARY as string,
      }),
    );
  }
}

/** Countdown icon overlays — run in ALL modes (daily countdown on guild icon) */
function startCountdownIcons(client: Client) {
  const countdownIconDefinitions = [
    {
      guildId: config.GUILD_ID_PRIMARY,
      targetDateString: config.COUNTDOWN_ICON_TARGET_DATE,
      baseIconFilename: "base-icon.gif",
      baseIconFallbackUrl:
        "https://cdn.discordapp.com/attachments/634583290984136716/1524160419399467168/whitemane-icon-fire-ashes-final.gif",
    },
    {
      guildId: config.GUILD_ID_CLOCK_CREW,
      targetDateString: config.COUNTDOWN_ICON_TARGET_DATE_CLOCK_CREW,
      baseIconFilename: "clock-crew-base-icon.png",
    },
  ];
  const activeCountdownDefinitions = countdownIconDefinitions.filter(
    (definition) => definition.guildId && definition.targetDateString,
  );
  for (const definition of activeCountdownDefinitions) {
    startIndependently(`Countdown icon of ${definition.guildId}`, async () => {
      const { parseTargetDateString } =
        await import("#root/utilities/CountdownIconOverlay.ts");
      return CountdownIconJob.startJob({
        client,
        guildId: definition.guildId as string,
        targetDate: parseTargetDateString(
          definition.targetDateString as string,
        ),
        baseIconFilename: definition.baseIconFilename,
        baseIconFallbackUrl: definition.baseIconFallbackUrl,
      });
    });
  }
}

export async function luposOnReady(
  client: Client,
  { mongo }: { mongo: MongoClient },
) {
  console.log(...LogFormatter.botReady(client));
  consoleLogAllGuilds(client);

  startIndependently("Database indexes", () =>
    ensureBotIndexes(mongo.db(MONGO_DB_NAME)),
  );

  // Every process that answers clicks finishes what the last one left, also
  // under maintenance: the games stay open then.
  if (mode !== "messages") startGoldRecovery(client);

  await warmUpRestPool(client);

  // ─── Maintenance Gate ──────────────────────────────────────────
  if (config.UNDER_MAINTENANCE) {
    showMaintenance(client);
    return;
  }

  DiscordUtilityService.setUserActivity(
    client,
    APRIL_FOOLS_MODE ? `:3` : `Don't @ me...`,
  );

  if (mode !== "messages") {
    startSharedWork(client, mongo);
  } else if (mode === "messages") {
    await startMessageWork(client);
  }

  startCountdownIcons(client);
}
