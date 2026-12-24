/**
 * Crash snapshots of the games in flight, one document per game: what
 * deathroll, royale and heist need to finish or void a game after a
 * restart. A snapshot is deleted only once its game's gold is settled.
 */

import type { Client, Guild, GuildTextBasedChannel } from "discord.js";
import type { Collection, Document } from "mongodb";
import { PROCESS_STARTED_AT, writeInOrder } from "./settlement.ts";

interface InterruptedGame {
  guildId: string;
  channelId: string;
  currentMessageId: string | null;
}

export function createSnapshotStore<Snapshot extends InterruptedGame>(
  label: string,
  idField: "gameId" | "heistId",
  getCollection: () => Collection,
) {
  const inOrder = (id: string, action: string, write: () => Promise<unknown>) =>
    writeInOrder(
      `${label}:${id}`,
      `[${label}] Failed to ${action} the snapshot of ${id}`,
      write,
    );

  return {
    /** Never rejects: resolves with whether the snapshot was written. */
    save(id: string, fields: Partial<Snapshot>, unset: string[] = []) {
      const update: Document = { $set: { ...fields, [idField]: id } };
      if (unset.length > 0) {
        update.$unset = Object.fromEntries(unset.map((name) => [name, ""]));
      }
      return inOrder(id, "write", () =>
        getCollection().updateOne({ [idField]: id }, update, { upsert: true }),
      );
    },

    /**
     * The interruption has been announced (and whatever else `unset`
     * stands for done): a later start must not do it again while the
     * game's gold is still to be settled.
     */
    markAnnounced(id: string, unset: string[] = []) {
      return inOrder(id, "mark", () =>
        getCollection().updateOne(
          { [idField]: id },
          {
            $set: { currentMessageId: null },
            ...(unset.length > 0
              ? { $unset: Object.fromEntries(unset.map((name) => [name, ""])) }
              : {}),
          },
        ),
      );
    },

    /** Never rejects: resolves with whether the snapshot is gone. */
    remove(id: string) {
      return inOrder(id, "delete", () =>
        getCollection().deleteOne({ [idField]: id }),
      );
    },

    /** The games an earlier process left behind, never one of this one's. */
    async fetchInterrupted() {
      return (await getCollection()
        .find({ updatedAt: { $not: { $gte: PROCESS_STARTED_AT } } })
        .toArray()) as unknown as Snapshot[];
    },
  };
}

/** Adds a notice to an interrupted game's message and takes its buttons. */
export async function closeInterruptedMessage(
  client: Client,
  game: InterruptedGame,
  notice: string,
): Promise<Guild | null> {
  const guild = await client.guilds.fetch(game.guildId).catch(() => null);
  if (!guild || !game.channelId || !game.currentMessageId) return guild;
  const channel = (await guild.channels
    .fetch(game.channelId)
    .catch(() => null)) as GuildTextBasedChannel | null;
  if (!channel?.isTextBased()) return guild;
  const message = await channel.messages
    .fetch(game.currentMessageId)
    .catch(() => null);
  await message
    ?.edit({ content: `${message.content}\n\n${notice}`, components: [] })
    .catch(() => {});
  return guild;
}
