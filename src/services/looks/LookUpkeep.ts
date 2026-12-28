// ============================================================
// LookUpkeep — what is taken out of the looks every night
// ============================================================
// Traits, photos and remarks whose message was deleted, traits that faded,
// and everything of members who left. It runs whether or not he is
// noticing looks himself.
// ============================================================

import { RESTJSONErrorCodes } from "discord.js";
import type { Client, Guild } from "discord.js";

import MongoService from "#root/services/MongoService.ts";
import {
  type PersonLook,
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
  ...traits.flatMap(({ sources }) => sources.map(({ messageId }) => messageId)),
  ...(photo ? [photo.messageId] : []),
];

/** The look without what faded or lost every message it came from. */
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
    // Lore never had a message to lose.
    if (trait.sources.length && !sources.length) return [];
    return [{ ...trait, sources }];
  });
  const isPhotoGone = look.photo && deleted.has(look.photo.messageId);
  return { ...look, traits, photo: isPhotoGone ? null : look.photo };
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
  const after = tidied(look, deleted, now);
  const isUnchanged =
    messagesOf(after).length === messagesOf(look).length &&
    after.traits.length === look.traits.length;
  if (isUnchanged) return;
  await updateLook(look.guildId, look.userId, (current) =>
    tidied(current, deleted, now),
  );
}

async function forgetDeletedRemarks(): Promise<void> {
  const messageIds = await lookObservations().distinct("messageId");
  const deleted = await deletedAmong(messageIds as string[]);
  if (!deleted.size) return;
  await lookObservations().deleteMany({
    messageId: { $in: [...deleted] },
  } as never);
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
