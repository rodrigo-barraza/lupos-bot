// ============================================================
// RolePicker.test.ts — the number on a button is Discord's, or absent
// ============================================================

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Collection } from "discord.js";
import type { ButtonInteraction, Client } from "discord.js";
import { warcraftFactions } from "#root/arrays/roles.ts";

vi.mock("#root/config.ts", () => ({
  default: { GUILD_ID_PRIMARY: "1", CHANNEL_ID_SELF_ROLES: "2" },
}));
vi.mock("#root/services/DiscordUtilityService.ts", () => ({
  default: {
    getChannelById: (client: Client, id: string) =>
      client.channels.cache.get(id),
    addRoleToMember: vi.fn(),
  },
}));
vi.mock("#root/services/AccountGuardService.ts", () => ({
  kickIfForbiddenCombo: vi.fn(),
}));

vi.mock("#root/formatters/LogFormatter.ts", () => ({
  default: new Proxy({}, { get: () => () => [] }),
}));

const { generateRolesEmbedMessage, handleRolePickerButton } =
  await import("#root/services/discord/RolePicker.ts");

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const [{ id: FACTION_ROLE_ID }] = warcraftFactions;

/** A client right after a start, whose Discord answers as told. */
function makeClient({
  get = async (): Promise<unknown> => ({}),
  fetch = async (): Promise<unknown> => new Collection(),
}) {
  const channel = { messages: { cache: { size: 1 }, fetch } };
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
  return client as unknown as Client;
}

/** The faction button's label after a refresh. */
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
  await generateRolesEmbedMessage(
    makeClient({ get, fetch: async () => pickerMessages }),
  );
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

  it("resolves, so that startup goes on, when the pickers cannot be read", async () => {
    const fetch = vi.fn().mockRejectedValue(new Error("no network"));
    await expect(
      generateRolesEmbedMessage(makeClient({ fetch })),
    ).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalled();
    expect(console.error).toHaveBeenCalled();
  });
});

describe("handleRolePickerButton", () => {
  it("tells the member they got the role though the pickers cannot be refreshed", async () => {
    vi.useFakeTimers();
    const client = makeClient({
      fetch: async () => {
        throw new Error("no network");
      },
    });
    const member = { id: "3", roles: { cache: new Map() } };
    const interaction = {
      customId: `pick-role-${FACTION_ROLE_ID}`,
      member,
      guild: {
        roles: client.guilds.cache.get("1")!.roles,
        members: { fetch: async () => member },
      },
      reply: vi.fn(async () => {}),
      editReply: vi.fn(async () => {}),
      deleteReply: vi.fn(async () => {}),
    };
    const press = handleRolePickerButton(
      client,
      interaction as unknown as ButtonInteraction,
    );
    await vi.advanceTimersByTimeAsync(6000);
    await expect(press).resolves.toBeUndefined();
    expect(interaction.editReply).toHaveBeenLastCalledWith({
      content: `Added <@&${FACTION_ROLE_ID}>!`,
    });
  });
});
