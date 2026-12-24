// ============================================================
// ChannelVisibility.test.ts — GET /guild/visible-channels' rules
// ============================================================
// A channel is readable with ViewChannel AND ReadMessageHistory (for
// the member, or @everyone when there is none); threads follow their
// parent, except private threads the member is not known to be in.
// ============================================================

import { beforeEach, describe, it, expect, vi } from "vitest";
import { ChannelType } from "discord.js";
import type { Channel, GuildBasedChannel } from "discord.js";
import {
  AGE_RESTRICTED_CHANNEL_ERROR,
  HIDDEN_CHANNEL_ERROR,
  NOT_PUBLIC_CHANNEL_ERROR,
  computeVisibleChannels,
  mayBeRepeated,
  scopeStatsToEveryone,
  scopeStatsToRequester,
} from "#root/services/discord/ChannelVisibility.ts";
import { recordDeletedThread } from "#root/services/discord/DeletedThreads.ts";
import {
  GUILD_ID,
  ManageThreads,
  ReadMessageHistory,
  REQUESTER_ID,
  STRANGER_ID,
  SendMessages,
  ViewChannel,
  asGuild,
  asMember,
  makeChannel,
  makeGuild,
  makeMember,
} from "#root/services/__tests__/support/fakeDiscord.ts";
import {
  createFakeDb,
  matches,
} from "#root/services/__tests__/support/fakeMongo.ts";

const CONFIGURED_ADULT_ID = "210000000000000008";
vi.mock("#root/config.ts", () => ({
  default: { CHANNEL_ID_BOOTY_BAE: "210000000000000008" },
}));

const db = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("#root/services/MongoService.ts", () => ({
  default: { getDb: () => db.current },
}));
beforeEach(() => {
  db.current = createFakeDb();
});

const READ = [ViewChannel, ReadMessageHistory];

function buildGuild() {
  const general = makeChannel({
    id: "210000000000000001",
    name: "general",
    grants: { [GUILD_ID]: READ, [REQUESTER_ID]: READ },
  });
  const staff = makeChannel({
    id: "210000000000000002",
    name: "staff",
    grants: { [GUILD_ID]: [], [REQUESTER_ID]: [] },
  });
  const members = makeChannel({
    id: "210000000000000003",
    name: "members-only",
    grants: { [GUILD_ID]: [], [REQUESTER_ID]: READ },
  });
  const noHistory = makeChannel({
    id: "210000000000000004",
    name: "announcements-no-history",
    grants: {
      [GUILD_ID]: [ViewChannel, SendMessages],
      [REQUESTER_ID]: [ViewChannel],
    },
  });
  const voice = makeChannel({
    id: "210000000000000005",
    name: "voice",
    type: ChannelType.GuildVoice,
    grants: { [GUILD_ID]: READ, [REQUESTER_ID]: READ },
  });
  const category = makeChannel({
    id: "210000000000000006",
    name: "category",
    type: ChannelType.GuildCategory,
    grants: { [GUILD_ID]: READ, [REQUESTER_ID]: READ },
  });
  const forum = makeChannel({
    id: "210000000000000007",
    name: "forum",
    type: ChannelType.GuildForum,
    grants: { [GUILD_ID]: READ, [REQUESTER_ID]: READ },
  });

  const publicThread = makeChannel({
    id: "220000000000000001",
    type: ChannelType.PublicThread,
    parent: general,
  });
  const staffThread = makeChannel({
    id: "220000000000000002",
    type: ChannelType.PublicThread,
    parent: staff,
  });
  const privateWithRequester = makeChannel({
    id: "220000000000000003",
    type: ChannelType.PrivateThread,
    parent: general,
    threadMemberIds: [REQUESTER_ID],
  });
  const privateWithout = makeChannel({
    id: "220000000000000004",
    type: ChannelType.PrivateThread,
    parent: general,
  });
  const forumPost = makeChannel({
    id: "220000000000000005",
    type: ChannelType.PublicThread,
    parent: forum,
  });
  // Only in its parent's threads.cache, not in guild.channels.cache.
  const archivedInParentCache = makeChannel({
    id: "220000000000000006",
    type: ChannelType.PublicThread,
    parent: members,
  });
  members.threads.cache.set(archivedInParentCache.id, archivedInParentCache);

  const guild = makeGuild({
    channels: [
      general,
      staff,
      members,
      noHistory,
      voice,
      category,
      forum,
      publicThread,
      staffThread,
      privateWithRequester,
      privateWithout,
      forumPost,
    ],
  });
  return { guild };
}

describe("computeVisibleChannels", () => {
  it("with no member lists what @everyone can read, and no private threads", () => {
    const { guild } = buildGuild();
    const visible = computeVisibleChannels(asGuild(guild), null);
    expect(visible.channelIds.sort()).toEqual([
      "210000000000000001", // general
      "210000000000000005", // voice text chat
      "210000000000000007", // forum (its posts are threads)
    ]);
    expect(visible.threadIds.sort()).toEqual([
      "220000000000000001", // public thread in #general
      "220000000000000005", // forum post
    ]);
  });

  it("for a member uses their permissions and the threads they are in", () => {
    const { guild } = buildGuild();
    const member = makeMember({ id: REQUESTER_ID });
    const visible = computeVisibleChannels(asGuild(guild), asMember(member));
    expect(visible.channelIds).toContain("210000000000000003"); // members-only
    expect(visible.channelIds).not.toContain("210000000000000002"); // staff
    expect(visible.threadIds).toContain("220000000000000003"); // private, joined
    expect(visible.threadIds).not.toContain("220000000000000004"); // private, not joined
    expect(visible.threadIds).not.toContain("220000000000000002"); // under #staff
    expect(visible.threadIds).toContain("220000000000000006"); // parent-cache only
  });

  it("needs ReadMessageHistory, not just ViewChannel", () => {
    const { guild } = buildGuild();
    const member = makeMember({ id: REQUESTER_ID });
    const visible = computeVisibleChannels(asGuild(guild), asMember(member));
    expect(visible.channelIds).not.toContain("210000000000000004");
    expect(
      computeVisibleChannels(asGuild(guild), null).channelIds,
    ).not.toContain("210000000000000004");
  });

  it("never lists categories or threads as channels", () => {
    const { guild } = buildGuild();
    const visible = computeVisibleChannels(asGuild(guild), null);
    expect(visible.channelIds).not.toContain("210000000000000006");
    expect(visible.channelIds.some((id) => id.startsWith("22"))).toBe(false);
  });

  it("shows a private thread to a member who can manage threads", () => {
    const { guild } = buildGuild();
    const general = guild.channels.cache.get("210000000000000001")!;
    general.grants[REQUESTER_ID] = [...READ, ManageThreads];
    const visible = computeVisibleChannels(
      asGuild(guild),
      asMember(makeMember({ id: REQUESTER_ID })),
    );
    expect(visible.threadIds).toContain("220000000000000004");
  });
});

/** All but what was written in these threads. */
const notIn = (threadIds: string[]) => ({
  $not: [{ $in: ["$channelId", threadIds] }],
});

/** Public threads under these channels, known by what each message says. */
function archivedUnder(channelIds: string[], deletedIds: string[] = []) {
  const open = [ChannelType.PublicThread, ChannelType.AnnouncementThread];
  return {
    $and: [
      { $in: ["$channel.parentId", channelIds] },
      { $in: ["$channel.type", open] },
      notIn(deletedIds),
    ],
  };
}

describe("scopeStatsToRequester", () => {
  function guildWithRequester() {
    const { guild } = buildGuild();
    const requester = makeMember({ id: REQUESTER_ID });
    guild.members.cache.set(REQUESTER_ID, requester);
    return guild;
  }

  it("without a requester covers every channel, or the one named", async () => {
    const guild = guildWithRequester();
    expect(
      await scopeStatsToRequester(asGuild(guild), undefined, undefined),
    ).toEqual({ allowed: true, filter: { $expr: notIn([]) }, visible: null });
    expect(
      await scopeStatsToRequester(asGuild(guild), "", "210000000000000002"),
    ).toEqual({
      allowed: true,
      filter: { channelId: "210000000000000002", $expr: notIn([]) },
      visible: null,
    });
  });

  it("with a requester covers what they can read, and archived public threads under it", async () => {
    const guild = guildWithRequester();
    const scope = await scopeStatsToRequester(
      asGuild(guild),
      REQUESTER_ID,
      undefined,
    );
    const expected = computeVisibleChannels(
      asGuild(guild),
      asMember(guild.members.cache.get(REQUESTER_ID)),
    );
    const visible = [...expected.channelIds, ...expected.threadIds];
    expect(scope).toEqual({
      allowed: true,
      filter: {
        $or: [
          { channelId: { $in: visible } },
          { $expr: archivedUnder(expected.channelIds) },
        ],
      },
      visible: new Set(visible),
    });
    expect(visible).not.toContain("210000000000000002"); // #staff
    expect(visible).not.toContain("220000000000000002"); // thread under #staff
    expect(visible).not.toContain("220000000000000004"); // private, not joined
  });

  it("an explicit thread that left the cache counts when its parent is readable", async () => {
    const guild = guildWithRequester();
    const scope = await scopeStatsToRequester(
      asGuild(guild),
      REQUESTER_ID,
      "220000000000000077",
    );
    const { channelIds } = computeVisibleChannels(
      asGuild(guild),
      asMember(guild.members.cache.get(REQUESTER_ID)),
    );
    expect(scope).toMatchObject({
      allowed: true,
      filter: {
        channelId: "220000000000000077",
        $expr: archivedUnder(channelIds),
      },
    });
  });

  it("keeps an explicit channel the requester can read, refuses one they cannot", async () => {
    const guild = guildWithRequester();
    expect(
      await scopeStatsToRequester(
        asGuild(guild),
        REQUESTER_ID,
        "210000000000000001",
      ),
    ).toMatchObject({
      allowed: true,
      filter: { channelId: "210000000000000001" },
    });
    expect(
      await scopeStatsToRequester(
        asGuild(guild),
        REQUESTER_ID,
        "210000000000000002",
      ),
    ).toEqual({ allowed: false, status: 403, error: HIDDEN_CHANNEL_ERROR });
  });

  it("404s a requester who is not a member, 400s a malformed id", async () => {
    const guild = guildWithRequester();
    expect(
      await scopeStatsToRequester(asGuild(guild), STRANGER_ID, undefined),
    ).toMatchObject({
      allowed: false,
      status: 404,
    });
    expect(
      await scopeStatsToRequester(asGuild(guild), "someone", undefined),
    ).toMatchObject({
      allowed: false,
      status: 400,
    });
  });
});

/** A command used in a channel of the guild, or in a DM. */
function usedIn(guild: ReturnType<typeof makeGuild> | null, id?: string) {
  const channel = id ? guild?.channels.cache.get(id) : null;
  return { guild: guild && asGuild(guild), channel: channel as Channel | null };
}

describe("scopeStatsToEveryone", () => {
  it("covers what @everyone can read, and archived threads under it", async () => {
    const { guild } = buildGuild();
    const scope = await scopeStatsToEveryone(usedIn(guild));
    const visible = computeVisibleChannels(asGuild(guild), null);
    expect(scope).toEqual({
      allowed: true,
      filter: {
        $or: [
          {
            channelId: { $in: [...visible.channelIds, ...visible.threadIds] },
          },
          { $expr: archivedUnder(visible.channelIds) },
        ],
      },
    });
    expect(JSON.stringify(scope)).not.toContain("210000000000000002"); // #staff
    expect(JSON.stringify(scope)).not.toContain("210000000000000003"); // members
  });

  it("takes a public channel, refuses one that is not, and a DM", async () => {
    const { guild } = buildGuild();
    expect(
      await scopeStatsToEveryone(usedIn(guild), "210000000000000001"),
    ).toEqual({
      allowed: true,
      filter: { channelId: "210000000000000001" },
    });
    expect(
      await scopeStatsToEveryone(usedIn(guild), "210000000000000002"),
    ).toEqual({
      allowed: false,
      error: NOT_PUBLIC_CHANNEL_ERROR,
    });
    expect(await scopeStatsToEveryone(usedIn(null))).toMatchObject({
      allowed: false,
    });
  });

  describe("age-restricted channels", () => {
    const GENERAL_ID = "210000000000000001";
    const ADULT_ID = "210000000000000009";
    const ADULT_THREAD_ID = "220000000000000009";
    const CONFIGURED_THREAD_ID = "220000000000000008";
    const ADULT_IDS = [
      ADULT_ID,
      ADULT_THREAD_ID,
      CONFIGURED_ADULT_ID,
      CONFIGURED_THREAD_ID,
    ];

    function guildWithAdults() {
      const grants = { [GUILD_ID]: READ };
      const adult = makeChannel({ id: ADULT_ID, nsfw: true, grants });
      const configured = makeChannel({ id: CONFIGURED_ADULT_ID, grants });
      const type = ChannelType.PublicThread;
      return makeGuild({
        channels: [
          makeChannel({ id: GENERAL_ID, grants }),
          adult,
          configured,
          makeChannel({ id: ADULT_THREAD_ID, type, parent: adult }),
          makeChannel({ id: CONFIGURED_THREAD_ID, type, parent: configured }),
        ],
      });
    }

    it("are left out of a public answer, with the threads under them", async () => {
      const scope = await scopeStatsToEveryone(
        usedIn(guildWithAdults(), ADULT_ID),
      );
      expect(scope).toEqual({
        allowed: true,
        filter: {
          $or: [
            { channelId: { $in: [GENERAL_ID] } },
            { $expr: archivedUnder([GENERAL_ID]) },
          ],
        },
      });
    });

    it.each(ADULT_IDS)(
      "%s counts when it is named in one of them",
      async (id) => {
        const guild = guildWithAdults();
        expect(
          await scopeStatsToEveryone(usedIn(guild, ADULT_THREAD_ID), id),
        ).toEqual({
          allowed: true,
          filter: { channelId: id },
        });
        expect(
          await scopeStatsToEveryone(usedIn(guild, GENERAL_ID), id),
        ).toEqual({
          allowed: false,
          error: AGE_RESTRICTED_CHANNEL_ERROR,
        });
      },
    );

    it.each(ADULT_IDS)(
      "nothing written in %s is repeated elsewhere",
      async (id) => {
        const channels = guildWithAdults().channels.cache;
        const channel = (channelId: string) =>
          channels.get(channelId) as unknown as Channel;
        expect(await mayBeRepeated(channel(id))).toBe(false);
        expect(await mayBeRepeated(channel(GENERAL_ID))).toBe(true);
      },
    );
  });
});

describe("mayBeRepeated", () => {
  const channelOf = (id: string) =>
    buildGuild().guild.channels.cache.get(id) as unknown as Channel;

  it.each([
    ["a public channel", "210000000000000001", true],
    ["a staff channel", "210000000000000002", false],
    ["a channel without its history", "210000000000000004", false],
    ["a public thread", "220000000000000001", true],
    ["a staff thread", "220000000000000002", false],
    ["a private thread", "220000000000000003", false],
  ])("%s: %s is %s", async (_name, id, repeated) => {
    expect(await mayBeRepeated(channelOf(id))).toBe(repeated);
  });

  it("a thread without its parent, a DM and an unknown channel may not", async () => {
    const orphan = Object.assign(channelOf("220000000000000001"), {
      parent: null,
    });
    const direct = { isDMBased: () => true } as unknown as Channel;
    const unreadable = [orphan, direct, undefined];
    expect(await Promise.all(unreadable.map(mayBeRepeated))).toEqual([
      false,
      false,
      false,
    ]);
  });

  it("a channel closed to one member stays public: @everyone reads it", async () => {
    const { guild } = buildGuild();
    const general = guild.channels.cache.get("210000000000000001")!;
    general.grants[STRANGER_ID] = [];
    expect(await mayBeRepeated(general as unknown as Channel)).toBe(true);
    expect(computeVisibleChannels(asGuild(guild), null).channelIds).toContain(
      general.id,
    );
  });
});

describe("a deleted thread", () => {
  const PUBLIC_THREAD_ID = "220000000000000001";
  const GENERAL_ID = "210000000000000001";

  /** The server after the thread went, and one that is only archived. */
  async function afterDeletion() {
    const { guild } = buildGuild();
    guild.members.cache.set(REQUESTER_ID, makeMember({ id: REQUESTER_ID }));
    const thread = guild.channels.cache.get(PUBLIC_THREAD_ID)!;
    guild.channels.cache.delete(PUBLIC_THREAD_ID);
    await recordDeletedThread(GUILD_ID, PUBLIC_THREAD_ID);
    const written = (channelId: string) => ({
      channelId,
      channel: { type: ChannelType.PublicThread, parentId: GENERAL_ID },
    });
    return {
      guild,
      thread: thread as unknown as GuildBasedChannel,
      // Saved after the deletion, so nothing marks it as deleted.
      lateMessage: written(PUBLIC_THREAD_ID),
      archivedMessage: written("220000000000000077"),
    };
  }

  it.each([undefined, PUBLIC_THREAD_ID])(
    "counts nowhere, not even what was saved after it went (named: %s)",
    async (named) => {
      const { guild, lateMessage, archivedMessage } = await afterDeletion();
      const scopes = await Promise.all([
        scopeStatsToEveryone(usedIn(guild), named),
        scopeStatsToRequester(asGuild(guild), REQUESTER_ID, named),
        scopeStatsToRequester(asGuild(guild), undefined, named),
      ]);
      for (const scope of scopes) {
        const { filter } = scope as { filter: Record<string, unknown> };
        expect(matches(lateMessage, filter)).toBe(false);
        expect(matches(archivedMessage, filter)).toBe(!named);
      }
    },
  );

  it("may not be repeated, though discord.js still holds it", async () => {
    const { thread } = await afterDeletion();
    expect(await mayBeRepeated(thread)).toBe(false);
  });
});
