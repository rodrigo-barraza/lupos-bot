// ============================================================
// EventListeners: how a handler is registered for an event of Discord
// ============================================================
// Part of the DiscordUtilityService facade, which callers go through. A
// handler gets the client, the database it asked for and what Discord sent;
// what it throws ends with it (runEventHandler).
// ============================================================

import { Events } from "discord.js";
import type {
  Client,
  GuildMember,
  Interaction,
  Message,
  PartialGuildMember,
  PartialMessage,
  Presence,
  VoiceState,
} from "discord.js";
import type { MongoClient } from "mongodb";

import DeletedMessageLogger from "#root/services/discord/DeletedMessageLogger.ts";
import { runEventHandler } from "#root/services/discord/EventHandler.ts";

/** Options for MongoDB-backed operations. */
interface MongoConnections {
  mongo: MongoClient;
  localMongo?: MongoClient;
}

export function onEventClientReady(
  client: Client,
  options: Record<string, unknown>,
  customFunction: (...args: unknown[]) => void,
) {
  return client.on(Events.ClientReady, () => {
    void runEventHandler("clientReady", customFunction, client, options);
  });
}

export function onEventMessageCreate(
  client: Client,
  { mongo, localMongo }: MongoConnections,
  customFunction: (...args: unknown[]) => void,
) {
  return client.on(Events.MessageCreate, (message: Message) => {
    void runEventHandler(
      "messageCreate",
      customFunction,
      client,
      { mongo, localMongo },
      message,
    );
  });
}

export function onEventMessageUpdate(
  client: Client,
  { mongo, localMongo }: MongoConnections,
  customFunction: (...args: unknown[]) => void,
) {
  return client.on(
    Events.MessageUpdate,
    (
      oldMessage: Message | PartialMessage,
      newMessage: Message | PartialMessage,
    ) => {
      void runEventHandler(
        "messageUpdate",
        customFunction,
        client,
        { mongo, localMongo },
        oldMessage,
        newMessage,
      );
    },
  );
}

/**
 * Hear deletions for the archive: `customFunction` takes one message, a
 * purge always goes to DeletedMessageLogger. Together, so that no mode
 * that archives the one can miss the other.
 */
export function onEventMessageDelete(
  client: Client,
  mongo: MongoClient,
  customFunction: (...args: unknown[]) => void,
) {
  DeletedMessageLogger.archivePurges(client, mongo);
  return client.on(Events.MessageDelete, (message) => {
    void runEventHandler(
      "messageDelete",
      customFunction,
      client,
      mongo,
      message,
    );
  });
}

/**
 * Forget deleted messages in this process (DeletedMessageLogger's
 * forgetDeletedMessage): one message, or every message of a purge.
 */
export function onEventMessageDeleteForget(client: Client) {
  return DeletedMessageLogger.forgetOnDelete(client);
}

/** A module that registers its own listeners, beside the ones here. */
export function onEventsOf(
  client: Client,
  mongo: MongoClient,
  module: {
    listen: (client: Client, mongo: MongoClient) => void;
  },
) {
  module.listen(client, mongo);
}

export function onEventGuildMemberAdd(
  client: Client,
  mongo: MongoClient,
  customFunction: (...args: unknown[]) => void,
) {
  return client.on(Events.GuildMemberAdd, (member: GuildMember) => {
    void runEventHandler(
      "guildMemberAdd",
      customFunction,
      client,
      mongo,
      member,
    );
  });
}

export function onEventGuildMemberAvailable(
  client: Client,
  mongo: MongoClient,
  customFunction: (...args: unknown[]) => void,
) {
  return client.on(Events.GuildMemberAvailable, (member) => {
    void runEventHandler(
      "guildMemberAvailable",
      customFunction,
      client,
      mongo,
      member,
    );
  });
}

export function onEventInteractionCreate(
  client: Client,
  mongo: MongoClient,
  customFunction: (...args: unknown[]) => void,
) {
  return client.on(Events.InteractionCreate, (interaction: Interaction) => {
    void runEventHandler(
      "interactionCreate",
      customFunction,
      client,
      mongo,
      interaction,
    );
  });
}

export function onEventPresenceUpdate(
  client: Client,
  customFunction: (...args: unknown[]) => void,
) {
  return client.on(
    Events.PresenceUpdate,
    (oldPresence: Presence | null, newPresence: Presence) => {
      void runEventHandler(
        "presenceUpdate",
        customFunction,
        client,
        oldPresence,
        newPresence,
      );
    },
  );
}

export function onEventVoiceStateUpdate(
  client: Client,
  mongo: MongoClient,
  customFunction: (...args: unknown[]) => void,
) {
  return client.on(
    Events.VoiceStateUpdate,
    (oldState: VoiceState, newState: VoiceState) => {
      void runEventHandler(
        "voiceStateUpdate",
        customFunction,
        client,
        mongo,
        oldState,
        newState,
      );
    },
  );
}

export function onEventChannelCreate(
  client: Client,
  customFunction: (...args: unknown[]) => void,
) {
  return client.on(Events.ChannelCreate, (channel) => {
    void runEventHandler("channelCreate", customFunction, client, channel);
  });
}

export function onEventAutoModerationActionExecution(
  client: Client,
  customFunction: (...args: unknown[]) => void,
) {
  return client.on(Events.AutoModerationActionExecution, (execution) => {
    void runEventHandler(
      "autoModerationActionExecution",
      customFunction,
      client,
      execution,
    );
  });
}

export function onEventGuildMemberRemove(
  client: Client,
  mongo: MongoClient,
  customFunction: (...args: unknown[]) => void,
) {
  return client.on(Events.GuildMemberRemove, (member) => {
    void runEventHandler(
      "guildMemberRemove",
      customFunction,
      client,
      mongo,
      member,
    );
  });
}

export function onEventGuildMemberUpdate(
  client: Client,
  mongo: MongoClient,
  customFunction: (...args: unknown[]) => void,
) {
  return client.on(
    Events.GuildMemberUpdate,
    (oldMember: GuildMember | PartialGuildMember, newMember: GuildMember) => {
      void runEventHandler(
        "guildMemberUpdate",
        customFunction,
        client,
        mongo,
        oldMember,
        newMember,
      );
    },
  );
}
