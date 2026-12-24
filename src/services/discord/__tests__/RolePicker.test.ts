// ============================================================
// RolePicker.test.ts — the number on a button is Discord's, or absent
// ============================================================

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Collection } from "discord.js";
import type { Client } from "discord.js";
import { warcraftFactions } from "#root/arrays/roles.ts";

vi.mock("#root/config.ts", () => ({
  default: { GUILD_ID_PRIMARY: "1", CHANNEL_ID_SELF_ROLES: "2" },
}));
vi.mock("#root/services/DiscordUtilityService.ts", () => ({
  default: {
    getChannelById: (client: Client, id: string) =>
      client.channels.cache.get(id),
  },
}));
vi.mock("#root/services/AccountGuardService.ts", () => ({
  kickIfForbiddenCombo: vi.fn(),
}));

const { generateRolesEmbedMessage } =
  await import("#root/services/discord/RolePicker.ts");

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

const [{ id: FACTION_ROLE_ID }] = warcraftFactions;

/** The faction button's label after a refresh right after a start. */
async function factionLabel(get: () => Promise<unknown>): Promise<string> {
  const edit = vi.fn().mockResolvedValue(undefined);
  const pickerMessages = new Collection([
    [
      "10",
      {
        author: { id: "lupos" },
        createdTimestamp: 1,
        components: [{ components: [{ customId: "pick-role-1" }] }],
        edit,
      },
    ],
  ]);
  const channel = {
    messages: { cache: { size: 1 }, fetch: async () => pickerMessages },
  };
  const client = {
    user: { id: "lupos" },
    rest: { get },
    guilds: { cache: new Map() },
    channels: { cache: new Map([["2", channel]]) },
  };
  client.guilds.cache.set("1", {
    id: "1",
    client,
    roles: {
      cache: new Collection([
        [
          FACTION_ROLE_ID,
          // Nobody who wears it is in memory yet.
          {
            id: FACTION_ROLE_ID,
            name: "Horde",
            rawPosition: 1,
            members: new Map(),
          },
        ],
      ]),
    },
  });
  await generateRolesEmbedMessage(client as unknown as Client);
  const [[{ components }]] = edit.mock.calls;
  return components[0].components[0].data.label;
}

describe("generateRolesEmbedMessage", () => {
  it("shows how many members Discord counts", async () => {
    expect(await factionLabel(async () => ({ [FACTION_ROLE_ID]: 4321 }))).toBe(
      "Horde (4321)",
    );
  });

  it("shows no number when Discord does not say", async () => {
    expect(
      await factionLabel(async () => {
        throw new Error("no network");
      }),
    ).toBe("Horde");
    expect(await factionLabel(async () => ({}))).toBe("Horde");
  });
});
