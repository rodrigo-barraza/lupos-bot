// ============================================================
// guildRoles.test.ts — who wears a role, after others had a hand in it
// ============================================================

import { describe, it, expect, vi, beforeEach } from "vitest";
import { makeFakeGuild } from "#root/jobs/__tests__/support/fakeGuild.ts";

const ROLE = "44";
let RoleHolders: typeof import("#root/jobs/guildRoles.ts").RoleHolders;

beforeEach(async () => {
  vi.resetModules(); // the member list is shared for minutes
  ({ RoleHolders } = await import("#root/jobs/guildRoles.ts"));
});

describe("RoleHolders", () => {
  it("lets go of a holder whose role someone else took", async () => {
    const scene = makeFakeGuild({
      people: [{ id: "1", roleIds: [ROLE] }, { id: "2" }],
      roleIds: [ROLE],
      inMemory: ["1"],
    });
    const holders = new RoleHolders(ROLE);
    expect(await holders.current(scene.guild)).toEqual(new Set(["1"]));
    await scene.guild.members.removeRole({ user: "1", role: ROLE });
    expect(await holders.current(scene.guild)).toEqual(new Set());
  });

  it("lets go of a holder who left, one it never had in memory included", async () => {
    const scene = makeFakeGuild({
      people: [
        { id: "1", roleIds: [ROLE] },
        { id: "2", roleIds: [ROLE] },
      ],
      roleIds: [ROLE],
    });
    const holders = new RoleHolders(ROLE);
    expect(await holders.current(scene.guild)).toEqual(new Set(["1", "2"]));
    scene.leave("1");
    expect(await holders.current(scene.guild)).toEqual(new Set(["2"]));
  });
});
