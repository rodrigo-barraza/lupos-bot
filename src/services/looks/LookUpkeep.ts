// ============================================================
// LookUpkeep — what is taken out of the looks again
// ============================================================
// What came from a message goes as it is deleted (withdrawMessages). Every
// night takes out what was deleted unheard, traits that faded, and
// everything of members who left, whether or not he is noticing looks.
// ============================================================

import { RESTJSONErrorCodes } from "discord.js";
import type { Client, Guild, GuildTextBasedChannel } from "discord.js";

import MongoService from "#root/services/MongoService.ts";
import {
  type LookPhoto,
  type PersonLook,
  sourcesOf,
  strengthOf,
} from "#root/services/looks/LookRecord.ts";
import {
  forgetPerson,
  lookObservations,
  looks,
  updateLook,
} from "#root/services/looks/LookStore.ts";

/** Which of these messages were deleted on Discord. */
async function deletedAmong(messageIds: string[]): Promise<Set<string>> {
  if (!messageIds.length) return new Set();
  const ids = await MongoService.getDb("local")
    .collection("Messages")
    .distinct("id", { id: { $in: messageIds }, isDeleted: true });
  return new Set(ids as string[]);
}

const messagesOf = ({ traits, photo }: PersonLook): string[] => [
  ...sourcesOf(traits),
  ...(photo ? [photo.messageId] : []),
];

/** Whether Discord no longer has a photo's message; a failure says nothing. */
async function isPhotoGone(
  client: Client,
  { messageId, channelId }: LookPhoto,
): Promise<boolean> {
  try {
    const channel = await client.channels.fetch(channelId);
    await (channel as GuildTextBasedChannel).messages.fetch({
      message: messageId,
      force: true,
    });
    return false;
  } catch (error: unknown) {
    const code = (error as { code?: unknown })?.code;
    return (
      code === RESTJSONErrorCodes.UnknownMessage ||
      code === RESTJSONErrorCodes.UnknownChannel
    );
  }
}

/** The look without what faded or lost the messages it came from. */
export function tidied(
  look: PersonLook,
  deleted: ReadonlySet<string>,
  now: number,
): PersonLook {
  const traits = look.traits.flatMap((trait) => {
    if (strengthOf(trait, now) === "gone") return [];
    const sources = trait.sources.filter(
      ({ messageId }) => !deleted.has(messageId),
    );
    // Any remark he noticed bears a trait out; one he was told needs every
    // message it was put together from. Lore never had one to lose.
    const lost = trait.sources.length - sources.length;
    const borneOut = trait.origin === "lupos" ? sources.length : !lost;
    if (lost && !borneOut) return [];
    return [{ ...trait, sources }];
  });
  const { photo } = look;
  const isWithdrawn = photo && deleted.has(photo.messageId);
  return { ...look, traits, photo: isWithdrawn ? null : photo };
}

/** Whether Discord says they are not in the server; a failure says nothing. */
async function hasLeft(guild: Guild, userId: string): Promise<boolean> {
  if (guild.members.cache.has(userId)) return false;
  try {
    await guild.members.fetch(userId);
    return false;
  } catch (error: unknown) {
    return (
      (error as { code?: unknown })?.code === RESTJSONErrorCodes.UnknownMember
    );
  }
}

async function tidyLook(client: Client, look: PersonLook, now: number) {
  const guild = client.guilds.cache.get(look.guildId);
  if (guild && (await hasLeft(guild, look.userId))) {
    await forgetPerson(look.guildId, look.userId);
    return;
  }
  const deleted = await deletedAmong(messagesOf(look));
  // Its message may be older than the archive, which then marks nothing.
  if (look.photo && (await isPhotoGone(client, look.photo))) {
    deleted.add(look.photo.messageId);
  }
  await tidyWithout(look, deleted, now);
}

async function tidyWithout(
  look: PersonLook,
  deleted: ReadonlySet<string>,
  now: number,
): Promise<void> {
  const after = tidied(look, deleted, now);
  const isUnchanged =
    messagesOf(after).length === messagesOf(look).length &&
    after.traits.length === look.traits.length;
  if (isUnchanged) return;
  await updateLook(look.guildId, look.userId, (current) =>
    tidied(current, deleted, now),
  );
}

const forgetRemarksIn = (messageIds: string[]) =>
  lookObservations().deleteMany({ messageId: { $in: messageIds } } as never);

async function forgetDeletedRemarks(): Promise<void> {
  const messageIds = await lookObservations().distinct("messageId");
  const deleted = await deletedAmong(messageIds as string[]);
  if (deleted.size) await forgetRemarksIn([...deleted]);
}

/**
 * Take out what came from messages that were just deleted. Never throws:
 * the night takes out what this could not.
 */
export async function withdrawMessages(messageIds: string[]): Promise<void> {
  try {
    await forgetRemarksIn(messageIds);
    const among = { $in: messageIds };
    const drawnOn = (await looks()
      .find({
        $or: [
          { "traits.sources.messageId": among },
          { "photo.messageId": among },
        ],
      } as never)
      .toArray()) as unknown as PersonLook[];
    for (const look of drawnOn) {
      await tidyWithout(look, new Set(messageIds), Date.now());
    }
  } catch (error: unknown) {
    console.warn(
      `🪞 [LookUpkeep] What came from ${messageIds.length} deleted message(s) is taken out tonight: ${(error as Error)?.message ?? error}`,
    );
  }
}

/** Tidy every look. One that fails is tried again the next night. */
export async function tidyLooks(
  client: Client,
  now = Date.now(),
): Promise<void> {
  await forgetDeletedRemarks();
  const all = (await looks().find().toArray()) as unknown as PersonLook[];
  for (const look of all) {
    try {
      await tidyLook(client, look, now);
    } catch (error: unknown) {
      console.warn(
        `🪞 [LookUpkeep] The look of ${look.userId} was not tidied: ${(error as Error)?.message ?? error}`,
      );
    }
  }
}
