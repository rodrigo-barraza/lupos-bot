/**
 * Playing one stage of a heist: from its message on the table to the crew's
 * success or failure, whichever input or clock decides it.
 */

import { Events } from "discord.js";
import type { Message, MessageCollector } from "discord.js";

/** The end reason of a collector the heist stopped itself. */
export const STOPPED = "manually stopped";

export interface StageOutcome {
  success: boolean;
  detail: string;
  /** What the stage's message says about it. */
  note: string;
}

/** The part of a collector a stage uses, whatever it collects. */
interface StageCollector<Item> {
  stop(reason?: string): void;
  on(event: "collect", listener: (item: Item) => void): unknown;
  on(
    event: "end",
    listener: (collected: unknown, reason: string) => void,
  ): unknown;
}

/**
 * Plays one stage until `judge` returns an outcome or time runs out. An
 * input is judged the moment it arrives, before anything is awaited, so
 * neither a second click nor the timer can overtake it. Only running out
 * of time is the crew's failure: a stage whose message or channel was
 * taken away rejects, which voids the heist.
 */
export function playStage<Item>(stage: {
  message: Message;
  collector: StageCollector<Item>;
  judge: (item: Item) => StageOutcome | null;
  timeUp: StageOutcome;
}): Promise<{ success: boolean; detail: string }> {
  const { message, collector, judge, timeUp } = stage;
  const content = message.content;
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = async ({ success, detail, note }: StageOutcome) => {
      if (settled) return;
      settled = true;
      collector.stop(STOPPED);
      await message
        .edit({ content: `${content}\n\n${note}`, components: [] })
        .catch(() => {});
      resolve({ success, detail });
    };

    collector.on("collect", (item: Item) => {
      const outcome = settled ? null : judge(item);
      if (outcome) void settle(outcome);
    });
    collector.on("end", (_collected: unknown, reason: string) => {
      if (settled || reason === STOPPED) return;
      if (reason === "time") void settle(timeUp);
      else reject(new Error(`stage ended by ${reason}`));
    });
  });
}

/**
 * Ends a collector when `message` is deleted, alone or in a purge. One that
 * collects a channel's messages does not know which message it belongs to.
 */
export function stopWithMessage(collector: MessageCollector, message: Message) {
  const { client } = message;
  const onDelete = ({ id }: { id: string }) => {
    if (id === message.id) collector.stop("messageDelete");
  };
  const onPurge = (deleted: { has(id: string): boolean }) => {
    if (deleted.has(message.id)) collector.stop("messageDelete");
  };
  client.on(Events.MessageDelete, onDelete);
  client.on(Events.MessageBulkDelete, onPurge);
  collector.once("end", () => {
    client.off(Events.MessageDelete, onDelete);
    client.off(Events.MessageBulkDelete, onPurge);
  });
}
