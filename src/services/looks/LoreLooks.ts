// ============================================================
// LoreLooks — the looks he knew before anyone could tell him
// ============================================================
// Written once into the records of the members they are about, where the
// members can see, change and strike them like any other look. A member who
// already has a look keeps it.
// ============================================================

import type { Document } from "mongodb";

import config from "#root/config.ts";
import MongoService from "#root/services/MongoService.ts";
import {
  emptyLook,
  type LookEffect,
  type LookPart,
} from "#root/services/looks/LookRecord.ts";
import { looks } from "#root/services/looks/LookStore.ts";
import { isDuplicateKeyError } from "#root/utilities/MongoErrors.ts";

type Told = [part: LookPart, effect: LookEffect, text: string];

const LORE_LOOKS: { title: string; userId: string; told: Told[] }[] = [
  {
    title: "Monad",
    userId: "217835744545341440",
    told: [
      ["body", "replaces", "Wario from the Nintendo games"],
      ["extras", "adds", "sunglasses"],
      ["extras", "adds", "a cigar in his mouth"],
    ],
  },
  {
    title: "Blitz",
    userId: "213542650341621760",
    told: [
      ["body", "replaces", "a dragon who is also a shaman"],
      ["extras", "adds", "carved totems standing all around"],
    ],
  },
  {
    title: "Grievous",
    userId: "227964410587643904",
    told: [
      ["face", "adds", "a shaved head and a tough action-hero jaw"],
      ["clothes", "adds", "a tank top"],
    ],
  },
  {
    title: "Wibbley",
    userId: "487412467773865984",
    told: [["body", "replaces", "an owlbear, a boomkin"]],
  },
  {
    title: "Bradshaw",
    userId: "187104149744123904",
    told: [["body", "adds", "purple skin"]],
  },
  {
    title: "Daddy Buck",
    userId: "153389565875322881",
    told: [["hair", "replaces", "a completely bald, shiny head"]],
  },
  {
    title: "Quark",
    userId: "405397216698826752",
    told: [["body", "replaces", "a Ferengi from Star Trek"]],
  },
];

const STATE_ID = "loreLooks";

interface LoreState extends Document {
  _id: string;
  movedAt: Date;
}

/** Put them into the records, once ever: a struck one is not put back. */
export async function moveLoreLooks(): Promise<void> {
  const guildId = config.GUILD_ID_PRIMARY;
  if (!guildId) return;
  const state = MongoService.getDb("local").collection<LoreState>("BotState");
  if (await state.findOne({ _id: STATE_ID })) return;
  const now = new Date();
  for (const { userId, told } of LORE_LOOKS) {
    const look = {
      ...emptyLook(guildId, userId),
      revision: 1,
      traits: told.map(([part, effect, text]) => ({
        part,
        text,
        effect,
        origin: "lore",
        by: null,
        held: false,
        invented: false,
        sources: [],
        setAt: now,
        lastSeenAt: now,
      })),
    };
    try {
      await looks().insertOne(look as never);
    } catch (error: unknown) {
      if (!isDuplicateKeyError(error)) throw error;
    }
  }
  await state.updateOne(
    { _id: STATE_ID },
    { $set: { movedAt: now } },
    { upsert: true },
  );
}
