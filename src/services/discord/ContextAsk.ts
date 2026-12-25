// ============================================================
// ContextAsk — a right-click command that asks Lupos about a message
// ============================================================
// "Wolf Verdict" and "Lupos: Draw This" (commands/context) are one tap
// on a message instead of replying to it and typing "@Lupos …". The
// interaction becomes the ask the member would have typed: a reply to
// the message, from them, that @mentions Lupos with the command's words.
// It goes through processMessage like any message, so every gate holds
// (ignore lists, maintenance, flagged words, the turn allowance), and
// his answer replies to the message they right-clicked, since the ask
// itself was never posted.
// ============================================================

import { Message, MessageType } from "discord.js";
import type { Client, MessageContextMenuCommandInteraction } from "discord.js";

import config from "#root/config.ts";
import MongoService from "#root/services/MongoService.ts";

/** Why a right-click ask was not sent on, or null when it was. */
export type ContextAskRefusal = string | null;

/** The raw message Discord would have sent for the typed ask. */
function rawAsk(
  interaction: MessageContextMenuCommandInteraction,
  words: string,
) {
  const { client, targetMessage: target, user } = interaction;
  const lupos = client.user;
  return {
    id: interaction.id,
    channel_id: target.channelId,
    guild_id: target.guildId ?? undefined,
    type: MessageType.Reply,
    content: `<@${lupos.id}> ${words}`,
    timestamp: new Date(interaction.createdTimestamp).toISOString(),
    edited_timestamp: null,
    tts: false,
    mention_everyone: false,
    mentions: [
      {
        id: lupos.id,
        username: lupos.username,
        discriminator: lupos.discriminator,
        global_name: lupos.globalName,
        avatar: lupos.avatar,
        bot: true,
      },
    ],
    mention_roles: [],
    attachments: [],
    embeds: [],
    pinned: false,
    author: {
      id: user.id,
      username: user.username,
      discriminator: user.discriminator,
      global_name: user.globalName,
      avatar: user.avatar,
      bot: user.bot,
    },
    message_reference: {
      message_id: target.id,
      channel_id: target.channelId,
      guild_id: target.guildId ?? undefined,
    },
  };
}

/**
 * The ask a right-click stands for, as a Message: what it posts goes to
 * the right-clicked message, since the ask itself is not in the channel.
 */
export function askFromInteraction(
  interaction: MessageContextMenuCommandInteraction,
  words: string,
): Message {
  const MessageClass = Message as unknown as new (
    client: Client<true>,
    data: unknown,
  ) => Message;
  const ask = new MessageClass(interaction.client, rawAsk(interaction, words));
  const target = interaction.targetMessage;
  Object.assign(ask, {
    // Never a detached channel post: if the right-clicked message is gone,
    // the answer has nothing to stand under and is not sent.
    reply: (options: Parameters<Message["reply"]>[0]) =>
      target.reply(
        typeof options === "string"
          ? { content: options, failIfNotExists: true }
          : { ...(options as object), failIfNotExists: true },
      ),
    react: (emoji: Parameters<Message["react"]>[0]) => target.react(emoji),
    // The ask was never posted, so Discord has no message with its id: a
    // refresh (the reply path fetches before sending) would 404 and the
    // answer would never go out. Refreshing the right-clicked message
    // instead fails only when it was deleted, which is when the answer
    // should not go out.
    fetch: async () => {
      await target.fetch(true);
      return ask;
    },
  });
  contextTargets.set(ask, target);
  return ask;
}

/** Each right-click ask's right-clicked message. */
const contextTargets = new WeakMap<Message, Message>();

/**
 * Ask ids by the id of the message they were right-clicked on, with when
 * each was asked. processMessage only queues the ask, so an entry lives as
 * long as an answer can take, not until processMessage returns.
 */
const asksByTarget = new Map<string, Map<string, number>>();

/** How long a right-click ask can still be answered (and so cancelled). */
const ASK_LIFETIME_MS = 15 * 60_000;

/** Whether a message is a right-click ask (never posted, answered elsewhere). */
export function isContextAsk(message: Message): boolean {
  return contextTargets.has(message);
}

/** Where an answer to this message goes: the right-clicked one for an ask. */
export function deliveryTargetOf(message: Message): Message {
  return contextTargets.get(message) ?? message;
}

/** The asks still running on a right-clicked message (to cancel on delete). */
export function askIdsOnTarget(
  targetId: string,
  nowMs: number = Date.now(),
): string[] {
  const asks = asksByTarget.get(targetId);
  if (!asks) return [];
  return [...asks]
    .filter(([, askedAt]) => nowMs - askedAt < ASK_LIFETIME_MS)
    .map(([askId]) => askId);
}

function trackAsk(targetId: string, askId: string, nowMs = Date.now()): void {
  for (const [id, asks] of asksByTarget) {
    for (const [oldAsk, askedAt] of asks) {
      if (nowMs - askedAt >= ASK_LIFETIME_MS) asks.delete(oldAsk);
    }
    if (asks.size === 0) asksByTarget.delete(id);
  }
  const asks = asksByTarget.get(targetId) ?? new Map<string, number>();
  asks.set(askId, nowMs);
  asksByTarget.set(targetId, asks);
}

/** Why Lupos won't take this right-click ask, or null to send it on. */
export function refusalFor(
  interaction: MessageContextMenuCommandInteraction,
): ContextAskRefusal {
  const target = interaction.targetMessage;
  if (target.guildId === config.GUILD_ID_GROBBULUS) {
    return "Lupos doesn't chat in this server.";
  }
  if (!MongoService.getClient("local")) {
    return "Lupos can't answer right now. Try again in a minute.";
  }
  return null;
}

/**
 * Send the ask on as a message would go: through every gate, to a turn.
 * Returns the ephemeral line the member sees.
 */
export async function sendAsk(
  interaction: MessageContextMenuCommandInteraction,
  words: string,
  accepted: string,
): Promise<string> {
  const refusal = refusalFor(interaction);
  if (refusal) return refusal;
  const localMongo = MongoService.getClient("local")!;
  const ask = askFromInteraction(interaction, words);
  const { processMessage } =
    await import("#root/services/discord/IncomingMessages.ts");
  console.log(
    `🖱️ [ContextAsk] ${interaction.user.username} asked Lupos "${words}" about message ${interaction.targetMessage.id}.`,
  );
  const targetId = interaction.targetMessage.id;
  trackAsk(targetId, ask.id);
  void processMessage(
    interaction.client,
    { mongo: localMongo, localMongo },
    ask,
    "CREATE",
  ).catch((error: unknown) =>
    console.error(`❌ [ContextAsk] The ask "${words}" failed:`, error),
  );
  return accepted;
}
