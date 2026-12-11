import { describe, expect, it } from "vitest";
import { GatewayIntentBits, IntentsBitField } from "discord.js";
import type { Client } from "discord.js";

import {
  PRESENCE_UNAVAILABLE_NOTE,
  presenceNotice,
  presenceVisible,
} from "../PresenceVisibility.ts";

const clientWith = (...intents: number[]) =>
  ({ options: { intents: new IntentsBitField(intents) } }) as unknown as Client;

// Granted today (2026-12-11): members and message content, not presence.
const today = clientWith(
  GatewayIntentBits.Guilds,
  GatewayIntentBits.GuildMembers,
  GatewayIntentBits.MessageContent,
);

describe("presence Lupos may claim", () => {
  it("is unknown without the GuildPresences intent, and says so", () => {
    expect(presenceVisible(today)).toBe(false);
    expect(presenceNotice(today)).toEqual({
      presenceAvailable: false,
      presenceNote: PRESENCE_UNAVAILABLE_NOTE,
    });
    expect(PRESENCE_UNAVAILABLE_NOTE).toContain("Never say someone is online");
  });

  it("is known once Discord grants GuildPresences", () => {
    const granted = clientWith(
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildPresences,
    );
    expect(presenceVisible(granted)).toBe(true);
    expect(presenceNotice(granted)).toEqual({ presenceAvailable: true });
  });
});
