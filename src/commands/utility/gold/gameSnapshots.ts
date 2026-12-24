/**
 * Crash snapshots of the games in flight, one document per game: what
 * deathroll, royale and heist need to finish or void a game after a
 * restart. A game's settlement deletes its snapshot in the transaction
 * that moves the gold, so a snapshot that is still there is still owed.
 */

import type { Client, GuildTextBasedChannel } from "discord.js";
import type { ClientSession, Document } from "mongodb";
import utilities from "#root/utilities.ts";
import { getMongoDb } from "../commandUtils.ts";
import { returnAbandonedStakes } from "./goldEscrow.ts";
import type { Stake } from "./goldEscrow.ts";
import type { GoldReason } from "./goldRepository.ts";
import { GOLD_TIMEOUT_MS, inTransaction, once } from "./goldTransaction.ts";
import { PROCESS_STARTED_AT } from "./settlement.ts";

interface InterruptedGame {
  gameId?: string;
  heistId?: string;
  guildId: string;
  channelId: string;
  currentMessageId: string | null;
}

export function createSnapshotStore<Snapshot extends InterruptedGame>(
  label: string,
  idField: "gameId" | "heistId",
  collectionName: string,
) {
  const snapshots = () => getMongoDb().collection(collectionName);
  /** The latest write of each game that is not through yet. */
  const lastWrites = new Map<string, Promise<void>>();

  /** Upserts a snapshot, behind its earlier writes. Never rejects. */
  function save(
    id: string,
    fields: Partial<Snapshot>,
    unset: string[] = [],
  ): Promise<void> {
    const update: Document = { $set: { ...fields, [idField]: id } };
    if (unset.length > 0) {
      update.$unset = Object.fromEntries(unset.map((name) => [name, ""]));
    }
    const write = async () => {
      try {
        await snapshots().updateOne({ [idField]: id }, update, {
          upsert: true,
          timeoutMS: GOLD_TIMEOUT_MS,
        });
      } catch (error: unknown) {
        console.error(
          `[${label}] Failed to write the snapshot of ${id}:`,
          utilities.errorMessage(error),
        );
      }
    };
    const current = (lastWrites.get(id) ?? Promise.resolve()).then(write);
    lastWrites.set(id, current);
    void current.then(() => {
      if (lastWrites.get(id) === current) lastWrites.delete(id);
    });
    return current;
  }

  /**
   * Settles a game for good: `work` moves its gold, paid out or returned,
   * and the snapshot goes with it. A game has one outcome: settling it
   * again, in whatever way, returns the first. Rejects when Mongo did not
   * take it or did not answer.
   */
  async function settle<Outcome>(
    id: string,
    work: (session: ClientSession) => Promise<Outcome>,
  ): Promise<Outcome> {
    // A write still on its way would bring the snapshot back.
    await lastWrites.get(id);
    return inTransaction(async (session) => {
      const outcome = await once(session, `${label}:${id}`, work);
      await snapshots().deleteOne({ [idField]: id }, { session });
      return outcome;
    });
  }

  /**
   * After a restart: settles every game an earlier process left behind,
   * then returns the stakes no snapshot accounts for. One game in trouble
   * does not keep the others waiting. Rejects while any of it is left.
   */
  async function recover(games: {
    settleOne: (game: Snapshot) => Promise<unknown>;
    /** The history entry of a game that was finished. */
    recordOf: (game: Snapshot) => Promise<unknown>;
    stakesOf: (game: Snapshot) => Stake[];
    reason: GoldReason;
    refundReason: GoldReason;
  }) {
    const interrupted = (await snapshots()
      .find({ updatedAt: { $not: { $gte: PROCESS_STARTED_AT } } })
      .toArray()) as unknown as Snapshot[];
    if (interrupted.length > 0) {
      console.log(
        `[${label}] Settling ${interrupted.length} interrupted games`,
      );
    }
    const unsettled: Snapshot[] = [];
    for (const game of interrupted) {
      try {
        // A settled game leaves no snapshot. One that did was paid before
        // there were receipts, and must be neither paid again nor refunded.
        const isPaid = await games.recordOf(game);
        await (isPaid
          ? settle(game[idField]!, async () => {})
          : games.settleOne(game));
      } catch (error: unknown) {
        unsettled.push(game);
        console.error(
          `[${label}] Could not settle an interrupted game:`,
          utilities.errorMessage(error),
        );
      }
    }
    const claimed = unsettled
      .flatMap(games.stakesOf)
      .flatMap(({ stakeKey }) => stakeKey ?? []);
    await returnAbandonedStakes(
      games.reason,
      games.refundReason,
      new Set(claimed),
    );
    if (unsettled.length > 0) {
      throw new Error(`${unsettled.length} interrupted games not settled`);
    }
  }

  return { save, settle, recover };
}

/** Adds a notice to an interrupted game's message and takes its buttons. */
export async function closeInterruptedMessage(
  client: Client,
  game: InterruptedGame,
  notice: string,
) {
  if (!game.channelId || !game.currentMessageId) return;
  const guild = await client.guilds.fetch(game.guildId).catch(() => null);
  const channel = (await guild?.channels
    .fetch(game.channelId)
    .catch(() => null)) as GuildTextBasedChannel | null | undefined;
  if (!channel?.isTextBased()) return;
  const message = await channel.messages
    .fetch(game.currentMessageId)
    .catch(() => null);
  await message
    ?.edit({ content: `${message.content}\n\n${notice}`, components: [] })
    .catch(() => {});
}
