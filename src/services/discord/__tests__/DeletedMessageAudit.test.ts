// Every deletion is recorded from its id alone and shown from the archive's
// copy when this process no longer holds the message. A purge is a number,
// not a flood of posts.

import { embedLength } from "discord.js";
import { fakeArchive } from "#root/services/__tests__/support/fakeArchive.ts";

vi.mock("#root/config.ts", () => ({
  default: {
    GUILD_ID_PRIMARY: "guild",
    CHANNEL_ID_DELETED_MESSAGES: "audit",
    CHANNEL_ID_HIGHLIGHTS: "highlights",
  },
}));
const send = vi.hoisted(() => vi.fn(async (_post: unknown) => ({})));
const channels = vi.hoisted(() => new Map<string, unknown>());
vi.mock("#root/services/DiscordUtilityService.ts", () => ({
  default: {
    getChannelName: (_client: unknown, id: string) => id,
    getChannelById: (_client: unknown, id: string) =>
      id === "audit" ? { send } : channels.get(id),
    getDisplayNameFromUserOrMember: ({
      user,
    }: {
      user: { username: string };
    }) => user.username,
  },
}));
vi.mock("#root/services/discord/ContextAsk.ts", () => ({
  askIdsOnTarget: () => [],
  deliveryTargetOf: (message: unknown) => message,
}));

vi.mock("#root/services/looks/LookUpkeep.ts", () => ({
  withdrawMessages: async () => {},
}));

const DiscordState = (await import("../DiscordState.ts")).default;
const { default: DeletedMessageLogger } =
  await import("../DeletedMessageLogger.ts");
const { ENTRY_ALLOWANCE, ENTRY_REFILL_MS, SUMMARY_DELAY_MS } =
  await import("../DeletedMessageAudit.ts");

const client = {} as never;
const CREATED = Date.parse("2026-06-01T12:00:00Z");

const archived = (id: string, fields: Record<string, unknown> = {}) => ({
  id,
  guildId: "guild",
  channelId: "general",
  author: { id: "7", username: "someone", bot: false },
  content: `words of ${id}`,
  createdTimestamp: CREATED,
  ...fields,
});

/** What Discord sends of a message this process does not hold. */
const uncached = (id: string, fields: Record<string, unknown> = {}) => ({
  id,
  partial: true,
  channelId: "general",
  guildId: "guild",
  fetch: vi.fn().mockRejectedValue(new Error("Unknown Message")),
  ...fields,
});

interface PostedEmbed {
  data: {
    title?: string;
    author?: { icon_url?: string };
    description?: string;
    image?: { url: string };
    fields?: { name: string; value: string }[];
  };
}

const posts = (): PostedEmbed["data"][] =>
  send.mock.calls.map(
    ([post]) => (post as { embeds: PostedEmbed[] }).embeds[0].data,
  );

function archiveOf(...docs: Record<string, unknown>[]) {
  const archive = fakeArchive();
  archive.docs("Messages").push(...docs);
  return archive;
}

let now = CREATED;

beforeEach(() => {
  // Every test starts with the whole allowance earned back.
  now += ENTRY_ALLOWANCE * ENTRY_REFILL_MS;
  vi.useFakeTimers({ now });
  send.mockClear();
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a deleted message this process does not hold", () => {
  it("is marked in the archive without asking Discord for it", async () => {
    const archive = archiveOf(archived("1"), archived("2"));
    const message = uncached("1");
    await DeletedMessageLogger.handleMessageDelete(
      client,
      archive.mongo,
      message as never,
    );
    expect(message.fetch).not.toHaveBeenCalled();
    const [deleted, other] = archive.docs("Messages");
    expect(deleted).toMatchObject({ isDeleted: true, deletedAt: new Date() });
    expect(other).not.toHaveProperty("isDeleted");
  });

  it("is shown from the archive's copy, with Discord's own media address", async () => {
    const original = "https://cdn.discordapp.com/a.png";
    const copy = "http://minio.internal/media/a.png";
    const archive = archiveOf(
      archived("1", {
        attachments: [
          { name: "a.png", url: copy, size: 2048, contentType: "image/png" },
        ],
        mediaArchive: { [original]: { publicUrl: copy } },
      }),
    );
    await DeletedMessageLogger.handleMessageDelete(
      client,
      archive.mongo,
      uncached("1") as never,
    );
    expect(posts()).toHaveLength(1);
    expect(posts()[0]).toMatchObject({
      title: "🗑️ Deleted Message in #general",
      description: "words of 1",
      image: { url: original },
    });
    expect(JSON.stringify(posts()[0])).not.toContain("minio.internal");
  });

  it("is shown however long it, its reply and its files are together", async () => {
    const answered = { author: { tag: "other" }, content: "r".repeat(2_000) };
    channels.set("general", { messages: { fetch: async () => answered } });
    const file = {
      name: `${"f".repeat(200)}.txt`,
      url: "https://cdn.discordapp.com/f.txt",
      size: 1024,
      contentType: "text/plain",
    };
    const archive = archiveOf(
      archived("1", {
        content: "w".repeat(4_096),
        attachments: Array.from({ length: 10 }, () => file),
        reference: { channelId: "general", messageId: "0" },
      }),
    );
    await DeletedMessageLogger.handleMessageDelete(
      client,
      archive.mongo,
      uncached("1") as never,
    );
    channels.clear();
    const [entry] = posts();
    expect(entry.fields).toHaveLength(2);
    expect(embedLength(entry as never)).toBe(6_000);
    expect(entry.description).toMatch(/^w{3000,}…$/);
    expect(entry.fields?.[1].value).toMatch(
      /^(\*\*\d\.\*\* \[.*\]\(.*\) • .*\n)+… and \d more$/,
    );
  });

  it("is shown with the picture its author has in this server", async () => {
    const archive = archiveOf(
      archived("1", { member: { displayName: "Someone", avatar: "abc" } }),
    );
    await DeletedMessageLogger.handleMessageDelete(
      client,
      archive.mongo,
      uncached("1") as never,
    );
    expect(posts()[0].author?.icon_url).toContain(
      "/guilds/guild/users/7/avatars/abc",
    );
  });

  it("is only marked when it is nobody's to see: another server, a bot, no copy", async () => {
    const archive = archiveOf(
      archived("1", { guildId: "elsewhere" }),
      archived("2", { author: { id: "8", username: "robot", bot: true } }),
    );
    const remove = (id: string, fields = {}) =>
      DeletedMessageLogger.handleMessageDelete(
        client,
        archive.mongo,
        uncached(id, fields) as never,
      );
    await remove("1", { guildId: "elsewhere" });
    await remove("2");
    await remove("3");
    expect(send).not.toHaveBeenCalled();
    expect(archive.docs("Messages").every((doc) => doc.isDeleted)).toBe(true);
  });

  it("logs one line, not a stack, when the archive refuses the mark", async () => {
    const archive = archiveOf(archived("1"));
    archive
      .collection("Messages")
      .updateMany.mockRejectedValueOnce(new Error("not authorized"));
    await DeletedMessageLogger.handleMessageDelete(
      client,
      archive.mongo,
      uncached("1", { guildId: "elsewhere" }) as never,
    );
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(console.warn).mock.calls[0]).toEqual([
      expect.stringMatching(/not authorized$/),
    ]);
  });
});

describe("many deletions", () => {
  it("are shown up to an allowance and then as one count", async () => {
    const ids = Array.from({ length: ENTRY_ALLOWANCE + 5 }, (_, i) => `m${i}`);
    const archive = archiveOf(...ids.map((id) => archived(id)));
    for (const id of ids) {
      await DeletedMessageLogger.handleMessageDelete(
        client,
        archive.mongo,
        uncached(id) as never,
      );
    }
    expect(posts()).toHaveLength(ENTRY_ALLOWANCE);
    expect(archive.docs("Messages").every((doc) => doc.isDeleted)).toBe(true);

    await vi.advanceTimersByTimeAsync(SUMMARY_DELAY_MS);
    expect(posts()).toHaveLength(ENTRY_ALLOWANCE + 1);
    expect(posts().at(-1)).toMatchObject({
      title: "🗑️ 5 more deleted messages",
      description: "**#general** • 5",
    });
  });
});

describe("a purge", () => {
  const purge = (ids: string[]) =>
    new Map(ids.map((id) => [id, uncached(id)])) as never;
  const channel = { id: "general", guildId: "guild" } as never;

  it("marks every message at once, cancels their replies and posts one count", async () => {
    const markCancelled = vi.spyOn(DiscordState, "markCancelled");
    const archive = archiveOf(archived("1"), archived("2"), archived("3"));
    await DeletedMessageLogger.handleMessageBulkDelete(
      client,
      archive.mongo,
      purge(["1", "2"]),
      channel,
    );
    expect(archive.docs("Messages").map((doc) => doc.isDeleted)).toEqual([
      true,
      true,
      undefined,
    ]);
    expect(archive.collection("Messages").updateMany).toHaveBeenCalledTimes(1);
    expect(markCancelled).toHaveBeenCalledWith("1");
    expect(markCancelled).toHaveBeenCalledWith("2");
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(SUMMARY_DELAY_MS);
    expect(posts()).toHaveLength(1);
    expect(posts()[0].title).toBe("🗑️ 2 more deleted messages");
  });

  it("is logged as a number when only a part of it was still live", async () => {
    const archive = archiveOf(
      archived("1", { isDeleted: true }),
      archived("2"),
    );
    await DeletedMessageLogger.handleMessageBulkDelete(
      client,
      archive.mongo,
      purge(["1", "2"]),
      channel,
    );
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("Soft-deleted 1 of 2 messages"),
    );
  });

  it("is heard wherever single deletions are archived", async () => {
    const handlers: Record<string, (...args: unknown[]) => void> = {};
    const listening = {
      on: (event: string, handler: () => void) => (handlers[event] = handler),
    } as never;
    const archive = archiveOf(archived("1"));
    DeletedMessageLogger.archivePurges(listening, archive.mongo);
    handlers.messageDeleteBulk(purge(["1"]), channel);
    await vi.advanceTimersByTimeAsync(0);
    expect(archive.docs("Messages")[0]).toHaveProperty("isDeleted", true);
  });
});
