// ============================================================
// DeletedThreads — a deleted thread takes its messages with it
// ============================================================
// Discord reports the thread, not each message in it, and the archive
// knows an archived thread and a deleted one apart only by this mark. A
// thread deleted while the bot was off keeps counting as archived.
// ============================================================

import { Events, GatewayDispatchEvents } from "discord.js";
import type { Client, GatewayDispatchPayload } from "discord.js";
import type { MongoClient } from "mongodb";
import { MONGO_DB_NAME } from "#root/constants.ts";
import { EXCLUDE_SOFT_DELETED } from "#root/constants/QueryFilters.ts";
import { runEventHandler } from "#root/services/DiscordUtilityService.ts";

async function markMessagesDeleted(
  mongo: MongoClient,
  thread: { guildId: string; channelId: string },
) {
  await mongo
    .db(MONGO_DB_NAME)
    .collection("Messages")
    .updateMany(
      { ...thread, ...EXCLUDE_SOFT_DELETED },
      { $set: { isDeleted: true, deletedAt: new Date() } },
    );
}

/**
 * Hears of them from the gateway itself: discord.js passes on only the
 * threads in its cache, which an archived one has left.
 */
function listen(client: Client, mongo: MongoClient) {
  client.on(Events.Raw, ({ t: type, d: data }: GatewayDispatchPayload) => {
    if (type !== GatewayDispatchEvents.ThreadDelete) return;
    const thread = { guildId: data.guild_id, channelId: data.id };
    void runEventHandler("threadDelete", () =>
      markMessagesDeleted(mongo, thread),
    );
  });
}

export default { listen };
