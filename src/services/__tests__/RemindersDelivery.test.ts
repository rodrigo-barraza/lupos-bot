// ============================================================
// RemindersDelivery.test.ts — once, though the answer never came
// ============================================================
// A send can reach Discord without its answer reaching Lupos, and a tick
// can take minutes. Neither may ping someone twice, nor let a reminder be
// cancelled that goes out anyway.
// ============================================================

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Collection, SnowflakeUtil } from "discord.js";
import { createFakeDb } from "#root/services/__tests__/support/fakeMongo.ts";
import {
  BOT_ID,
  CHANNEL_ID,
  REQUESTER_ID,
  STRANGER_ID,
  asClient,
  conversationBody,
  makeScene,
} from "#root/services/__tests__/support/fakeDiscord.ts";

const fakeDb = createFakeDb();
vi.mock("../MongoService.ts", () => ({
  default: { getDb: () => fakeDb },
}));

const { cancelReminder, createReminder, deliverDueReminders } =
  await import("#root/services/RemindersService.ts");
const { runAgentAction } =
  await import("#root/services/discord/AgentActionGuards.ts");

const NOW = Date.parse("2026-09-22T12:00:00Z");
const MINUTE = 60_000;

function reminders() {
  return fakeDb.collection("Reminders");
}

/** Schedules a reminder due a minute from NOW; returns its id. */
async function scheduleDue(
  scene: ReturnType<typeof makeScene>,
  text = "stretch",
) {
  const { reminder } = await createReminder(
    asClient(scene.client),
    conversationBody({ text, delayMinutes: 1 }),
    NOW,
  );
  return reminder.id;
}

beforeEach(() => {
  fakeDb.reset();
  // Held still: only what a test sets moves it.
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("deliverDueReminders after an attempt without an answer", () => {
  interface Post {
    id: string;
    author: { id: string };
    content: string;
    nonce: string | null;
    createdAt: Date;
  }

  /** A channel that keeps what is posted, and lists it as Discord does. */
  function rememberPosts(
    scene: ReturnType<typeof makeScene>,
    posts: Post[] = [],
  ) {
    const post = (
      content: string,
      { authorId = BOT_ID, nonce = null as string | null } = {},
    ) => {
      const id = SnowflakeUtil.generate({
        timestamp: Date.now() + posts.length,
      }).toString();
      posts.push({
        id,
        author: { id: authorId },
        content,
        nonce,
        createdAt: new Date(),
      });
      return { id, url: "u" };
    };
    scene.channel.send.mockImplementation(async (payload) =>
      post((payload as { content: string }).content),
    );
    scene.channel.messages.fetch.mockImplementation((async (query: {
      after: string;
      limit: number;
    }) => {
      const page = posts
        .filter(({ id }) => BigInt(id) > BigInt(query.after))
        .slice(0, query.limit)
        .reverse();
      return new Collection(page.map((message) => [message.id, message]));
    }) as never);
    return { posts, post };
  }

  const deliverAt = (
    scene: ReturnType<typeof makeScene>,
    minutes: number,
    deliver = deliverDueReminders,
  ) => {
    vi.setSystemTime(NOW + minutes * MINUTE);
    return deliver(asClient(scene.client));
  };

  const lostAnswer = () =>
    Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });

  it("does not post again what Discord accepted before the connection dropped", async () => {
    const scene = makeScene();
    const id = await scheduleDue(scene);
    const { posts, post } = rememberPosts(scene);
    scene.channel.send.mockImplementationOnce(async (payload) => {
      post((payload as { content: string }).content);
      throw lostAnswer();
    });

    expect(await deliverAt(scene, 2)).toMatchObject({ retrying: 1 });
    expect(await deliverAt(scene, 20)).toEqual({
      sent: 1,
      failed: 0,
      retrying: 0,
    });
    expect(posts).toHaveLength(1);
    expect(reminders().documents.find((doc) => doc.id === id)).toMatchObject({
      status: "sent",
      sentAt: posts[0].createdAt,
    });
  });

  it("does not post again after a restart what was never stored as sent", async () => {
    const scene = makeScene();
    await scheduleDue(scene);
    const { posts, post } = rememberPosts(scene);
    const write = vi
      .spyOn(reminders(), "updateOne")
      .mockRejectedValue(new Error("mongo down"));
    // More was said just before it than fits one page of messages.
    scene.channel.send.mockImplementationOnce(async (payload) => {
      for (let index = 0; index < 120; index++)
        post("chatter", { authorId: STRANGER_ID });
      return post((payload as { content: string }).content);
    });
    await deliverAt(scene, 2).catch(() => {});
    write.mockRestore();
    expect(posts).toHaveLength(121);

    vi.resetModules();
    const restarted = await import("#root/services/RemindersService.ts");
    expect(await deliverAt(scene, 30, restarted.deliverDueReminders)).toEqual({
      sent: 1,
      failed: 0,
      retrying: 0,
    });
    expect(scene.channel.send).toHaveBeenCalledTimes(1);
  });

  it("posts a retry when only another reminder with the same text got through", async () => {
    const scene = makeScene();
    await scheduleDue(scene, "drink water");
    const { posts, post } = rememberPosts(scene);
    scene.channel.send.mockRejectedValueOnce(lostAnswer());
    await deliverAt(scene, 2);
    post(`⏰ <@${REQUESTER_ID}> drink water`, { nonce: "reminder-another" });

    await deliverAt(scene, 2.5);
    expect(posts).toHaveLength(2);
  });

  it("waits when it cannot tell whether an earlier attempt got through", async () => {
    const scene = makeScene();
    await scheduleDue(scene);
    rememberPosts(scene);
    scene.channel.send.mockRejectedValueOnce(lostAnswer());
    scene.channel.messages.fetch.mockRejectedValueOnce(lostAnswer());
    await deliverAt(scene, 2);

    expect(await deliverAt(scene, 3)).toMatchObject({ retrying: 1 });
    expect(scene.channel.send).toHaveBeenCalledTimes(1);
    expect(await deliverAt(scene, 4)).toMatchObject({ sent: 1 });
  });
});

describe("deliverDueReminders when Discord is slow", () => {
  const cancel = (id: string) =>
    runAgentAction("cancel", () =>
      cancelReminder(conversationBody({ reminderId: id })),
    );

  it("keeps the last of a slow batch from being cancelled mid-send", async () => {
    const scene = makeScene();
    await scheduleDue(scene, "first");
    const id = await scheduleDue(scene, "second");
    reminders().documents.find((doc) => doc.id === id)!.dueAt = new Date(
      NOW + 1.5 * MINUTE,
    );
    let cancelStatus: number | undefined;
    scene.channel.send.mockImplementationOnce(async () => {
      vi.setSystemTime(NOW + 8 * MINUTE);
      return { id: "1", url: "u" };
    });
    scene.channel.send.mockImplementationOnce(async () => {
      cancelStatus = (await cancel(id)).status;
      return { id: "2", url: "u" };
    });

    vi.setSystemTime(NOW + 2 * MINUTE);
    expect(await deliverDueReminders(asClient(scene.client))).toMatchObject({
      sent: 2,
    });
    expect(cancelStatus).toBe(409);
    expect(reminders().documents.find((doc) => doc.id === id)?.status).toBe(
      "sent",
    );
  });

  it("does not post one that was cancelled while its channel was looked up", async () => {
    const scene = makeScene();
    const id = await scheduleDue(scene);
    const { channels } = scene.guild;
    const channel = channels.cache.get(CHANNEL_ID)!;
    channels.cache.delete(CHANNEL_ID);
    channels.fetch.mockImplementationOnce(async () => {
      vi.setSystemTime(NOW + 8 * MINUTE);
      expect((await cancel(id)).status).toBe(200);
      return channel;
    });

    vi.setSystemTime(NOW + 2 * MINUTE);
    expect(await deliverDueReminders(asClient(scene.client))).toEqual({
      sent: 0,
      failed: 0,
      retrying: 0,
    });
    expect(scene.channel.send).not.toHaveBeenCalled();
    expect(reminders().documents.find((doc) => doc.id === id)?.status).toBe(
      "cancelled",
    );
  });
});
