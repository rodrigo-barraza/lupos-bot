// ============================================================
// PresenceVisibility — what Lupos may say about who is online
// ============================================================
// Discord has not granted Lupos the GuildPresences intent, so every
// member's presence is null: everyone would read as "offline", nobody
// as playing anything. Until the intent is granted (the boot reads the
// application's flags, DiscordWrapper.applyGrantedIntents), the data
// the agent reads says presence is unknown instead of claiming it.
// ============================================================

import { GatewayIntentBits } from "discord.js";
import type { Client } from "discord.js";

import { hasGatewayIntent } from "#root/wrappers/DiscordWrapper.ts";

export const PRESENCE_UNAVAILABLE_NOTE =
  "Lupos can't see anyone's online status, custom status or what they're playing (Discord hasn't granted the Presence intent). Never say someone is online, offline, idle or playing something.";

/** Whether this client receives members' presence. */
export function presenceVisible(client: Client | null | undefined): boolean {
  return hasGatewayIntent(client, GatewayIntentBits.GuildPresences);
}

/** The fields a response carries about presence being known. */
export function presenceNotice(client: Client | null | undefined): {
  presenceAvailable: boolean;
  presenceNote?: string;
} {
  return presenceVisible(client)
    ? { presenceAvailable: true }
    : { presenceAvailable: false, presenceNote: PRESENCE_UNAVAILABLE_NOTE };
}
