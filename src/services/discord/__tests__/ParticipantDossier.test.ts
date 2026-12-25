// The "About me" block: everything the prompt says about the person Lupos
// is answering, line by line and in order.

import "./support/replyTurnScene.ts";
import {
  alice,
  ALICE_ID,
  memberOf,
  NOW,
  person,
  said,
} from "./support/replyTurnScene.ts";
import { Collection } from "discord.js";

const { generateDescription } = await import("../ParticipantDossier.ts");

const HOUR = 60 * 60 * 1000;

function describePerson({
  user = alice,
  member,
  participant = user,
  history = [],
  avatars = [],
  channel = { id: "c" },
}: {
  user?: object;
  member?: object;
  participant?: object | null;
  history?: object[];
  avatars?: [string, string][];
  channel?: object | null;
}) {
  return generateDescription(
    "before",
    said("9", alice, "hi", { channel }) as never,
    participant as never,
    history as never,
    new Collection(avatars) as never,
    member as never,
    (participant === user ? user : undefined) as never,
  );
}

const mayDo = (...allowed: string[]) => ({
  has: (permission: string) => allowed.includes(permission),
});
const roles = (names: string[], highest?: string) => ({
  cache: new Collection(names.map((name) => [name, { name }])),
  highest: highest ? { name: highest } : null,
});
/** A member with nothing to say about them. */
const plainMember = (extra: object = {}) =>
  memberOf(alice, {
    permissions: mayDo(),
    permissionsIn: () => mayDo("SendMessages", "ViewChannel"),
    roles: roles(["@everyone"]),
    ...extra,
  });

const linesOf = (text: string) => text.split("\n");

describe("generateDescription", () => {
  it("says everything it knows of a member, in order", async () => {
    const user = person(ALICE_ID, "alice", {
      globalName: "Alice A",
      accentColor: 0xff,
      bot: true,
    });
    const member = memberOf(user, {
      nickname: "Al",
      presence: {
        status: "online",
        clientStatus: { desktop: "online", mobile: "idle" },
        activities: [
          { type: 4, name: "Custom Status", state: "brb" },
          { type: 0, name: "WoW", state: "Molten Core" },
          { type: 2, name: "Spotify", state: null },
        ],
      },
      communicationDisabledUntilTimestamp: NOW + 2 * HOUR,
      joinedTimestamp: Date.parse("2024-06-15T19:00:00Z"),
      premiumSinceTimestamp: Date.parse("2026-06-12T19:00:00Z"),
      permissions: mayDo("Administrator", "KickMembers", "ManageRoles"),
      permissionsIn: () => mayDo(),
      kickable: true,
      manageable: true,
      roles: roles(["@everyone", "Wolf", "Raider"], "Raider"),
      displayHexColor: "#FF0000",
      voice: {
        channel: { name: "Lounge" },
        selfDeaf: true,
        selfMute: true,
        streaming: true,
        cameraOn: true,
        suppress: true,
        requestToSpeakTimestamp: NOW,
      },
    });
    const history = [
      said("1", user, "a", { createdTimestamp: NOW - 3 * HOUR }),
      said("2", person("5", "zed"), "b"),
      said("9", user, "hi", { createdTimestamp: NOW }),
    ];
    const text = await describePerson({
      user,
      member,
      history,
      avatars: [[ALICE_ID, "https://a.example/alice.png"]],
    });
    expect(linesOf(text)).toEqual([
      "before",
      "",
      `# About me: Al • alice • Alice A • <@${ALICE_ID}>`,
      "- PRIMARY TARGET: You're replying to me only (aware of others but ignore them)",
      "- Avatar URL: https://a.example/alice.png",
      "- Total from the last 3 messages: 2 messages",
      `- Discord user ID tag (use this to mention/tag them): <@${ALICE_ID}>`,
      "- Nickname: Al",
      "- Name: Alice A",
      "- Username: alice",
      "- Status: online",
      "- Active on: desktop, mobile",
      '- Custom status: "brb"',
      "- Activities: Playing WoW: (Molten Core), Listening to Spotify",
      "- Profile color (their choice of color): Blue (#0000FF)",
      "- Account creation date: January 01, 2020 at 12:00:00 PM (6 years ago)",
      "- Last message sent on: June 15, 2026 at 9:00:00 AM (3 hours ago)",
      "- Timed out until: in 2 hours",
      "- Join date: June 15, 2024 at 12:00:00 PM (2 years ago)",
      "- Boosting since: June 12, 2026 at 12:00:00 PM (3 days ago)",
      "- Has administrator permissions",
      "- Moderation permissions: KickMembers, ManageRoles",
      "- Cannot send messages in this channel",
      "- Cannot view this channel (but was mentioned)",
      "- You can kick or ban them from the server",
      "- You can manage this user's roles",
      "- Roles: Wolf, Raider",
      "- Current highest role: Raider",
      "- Display name color (dependant on current highest role): Red (#FF0000)",
      "- They are a bot",
      "- In voice channel: Lounge",
      "- Deafened in voice",
      "- Muted in voice",
      "- Streaming in voice",
      "- Camera on in voice",
      "- Suppressed in voice",
      "- Requested to speak in voice",
    ]);
  });

  it("says little of a member with nothing set", async () => {
    const text = await describePerson({
      member: plainMember({
        presence: {
          status: "idle",
          clientStatus: { web: "idle" },
          activities: [],
        },
        communicationDisabledUntilTimestamp: NOW - 24 * HOUR,
        voice: { channel: null, selfMute: true },
      }),
    });
    expect(linesOf(text).slice(3)).toEqual([
      "- PRIMARY TARGET: You're replying to me only (aware of others but ignore them)",
      `- Discord user ID tag (use this to mention/tag them): <@${ALICE_ID}>`,
      "- Username: alice",
      "- Status: idle",
      "- Account creation date: January 01, 2020 at 12:00:00 PM (6 years ago)",
      "- Last timed out at: yesterday",
      "- You cannot kick or ban them from the server. You do not have permission to do so.",
      "- You cannot manage this user's roles.",
      "- Roles: No roles",
    ]);
  });

  it("does not look at channel permissions without a channel", async () => {
    const permissionsIn = vi.fn();
    const text = await describePerson({
      member: plainMember({ permissionsIn }),
      channel: null,
    });
    expect(permissionsIn).not.toHaveBeenCalled();
    expect(text).not.toContain("this channel");
  });

  it("says that someone who is no member has left", async () => {
    const text = await describePerson({});
    expect(linesOf(text).at(-1)).toBe(
      "- They have left the server and are no longer in the chat because they ran away.",
    );
    expect(text).not.toContain("Roles");
  });

  it("finds the user on the member, then on the participant", async () => {
    const tag = `<@${ALICE_ID}>`;
    const noUser = { user: undefined as never };
    expect(
      await describePerson({ ...noUser, participant: { user: alice } }),
    ).toContain(tag);
    expect(await describePerson({ ...noUser, participant: alice })).toContain(
      tag,
    );
    expect(
      await describePerson({
        ...noUser,
        participant: null,
        member: plainMember(),
      }),
    ).toContain(tag);
  });

  it("leaves the prompt as it was when there is nobody to describe", async () => {
    expect(await describePerson({ participant: null })).toBe("before");
    expect(console.error).toHaveBeenCalledWith(
      "No user found for participant:",
      null,
    );
  });
});
