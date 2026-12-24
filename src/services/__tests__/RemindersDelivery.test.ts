// ============================================================
// RemindersDelivery.test.ts — once, though the answer never came
// ============================================================
// A send can reach Discord without its answer reaching Lupos, and a tick
// can take minutes. Neither may ping someone twice, nor let a reminder be
// cancelled that goes out anyway.
// ============================================================

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Collection, DiscordAPIError, SnowflakeUtil } from "discord.js";
import { createFakeDb } from "#root/services/__tests__/support/fakeMongo.ts";
import {
  BOT_ID,
  CHANNEL_ID,
  ReadMessageHistory,
  STRANGER_ID,
  SendMessages,
  ViewChannel,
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
  vi.useFakeTimers({
    toFake: ["Date", "setInterval", "clearInterval"],
    now: NOW,
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/**
 * A channel that keeps what is posted, and lists it as Discord does: a
 * nonce sent again within minutes gets the first post back, and is gone
 * from a message that is listed later.
 */
function rememberPosts(scene: ReturnType<typeof makeScene>) {
  const posts: {
    id: string;
    author: { id: string };
    content: string;
    nonce: null;
    createdAt: Date;
  }[] = [];
  const byNonce = new Map<string, (typeof posts)[number]>();
  const post = (content: string, authorId = BOT_ID) => {
    const message = {
      id: SnowflakeUtil.generate({
        timestamp: Date.now() + posts.length,
      }).toString(),
      author: { id: authorId },
      content,
      nonce: null,
      createdAt: new Date(),
    };
    posts.push(message);
    return message;
  };
  const accept = async (payload: unknown) => {
    const { content, nonce } = payload as { content: string; nonce: string };
    const known = byNonce.get(nonce);
    if (known && Date.now() - known.createdAt.getTime() < 3 * MINUTE) {
      return { ...known, url: "u" };
    }
    const message = post(content);
    byNonce.set(nonce, message);
    return { ...message, url: "u" };
  };
  scene.channel.send.mockImplementation(accept);
  scene.channel.messages.fetch.mockImplementation((async (query: {
    after: string;
    limit: number;
  }) => {
    const page = posts
      .filter(({ id }) => BigInt(id) > BigInt(query.after))
      .slice(0, query.limit)
      .reverse();
    return new Collection(
      scene.channel.permissionsFor(BOT_ID).has(ReadMessageHistory)
        ? page.map((message) => [message.id, message])
        : [],
    );
  }) as never);
  return { posts, post, accept };
}

const lostAnswer = () =>
  Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });

const refusal = (code: number, status: number) =>
  new DiscordAPIError({ code, message: "No" }, code, status, "POST", "u", {});

function deliverAt(
  scene: ReturnType<typeof makeScene>,
  minutes: number,
  deliver = deliverDueReminders,
) {
  vi.setSystemTime(NOW + minutes * MINUTE);
  return deliver(asClient(scene.client));
}

const cancel = (id: string) =>
  runAgentAction("cancel", () =>
    cancelReminder(conversationBody({ reminderId: id })),
  );

/** The delivery of a process that remembers nothing of the one before. */
async function restarted() {
  vi.resetModules();
  const service = await import("#root/services/RemindersService.ts");
  return service.deliverDueReminders;
}

describe("deliverDueReminders after an attempt without an answer", () => {
  it("does not post again what Discord accepted before the connection dropped", async () => {
    const scene = makeScene();
    const id = await scheduleDue(scene);
    const { posts, accept } = rememberPosts(scene);
    scene.channel.send.mockImplementationOnce(async (payload) => {
      await accept(payload);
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
      sentMessageId: posts[0].id,
    });
  });

  it("does not post again though a retry would wait out the nonce", async () => {
    const scene = makeScene();
    await scheduleDue(scene);
    const { posts, accept } = rememberPosts(scene);
    scene.channel.send
      .mockImplementationOnce(async (payload) => {
        await accept(payload);
        throw lostAnswer();
      })
      .mockImplementationOnce(async (payload) => {
        vi.setSystemTime(NOW + 10 * MINUTE);
        return accept(payload);
      });
    await deliverAt(scene, 2);
    expect(await deliverAt(scene, 2.5)).toMatchObject({ sent: 1 });
    expect(posts).toHaveLength(1);
  });

  it("cannot be cancelled while it may already have been posted", async () => {
    const scene = makeScene();
    const id = await scheduleDue(scene);
    const { posts, accept } = rememberPosts(scene);
    scene.channel.send.mockImplementationOnce(async (payload) => {
      await accept(payload);
      throw lostAnswer();
    });
    await deliverAt(scene, 2);
    const refused = await cancel(id);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe(
      "That reminder is being delivered or may already have been posted, so it is too late to cancel.",
    );
    expect(await deliverAt(scene, 2.5)).toMatchObject({ sent: 1 });
    expect(posts).toHaveLength(1);
  });

  it("can be cancelled once Discord refused it, and an earlier send left nothing", async () => {
    const scene = makeScene();
    const id = await scheduleDue(scene);
    rememberPosts(scene);
    scene.channel.send
      .mockRejectedValueOnce(lostAnswer())
      .mockRejectedValueOnce(refusal(20028, 429));
    await deliverAt(scene, 2);
    expect((await cancel(id)).status).toBe(409);
    await deliverAt(scene, 2.5);
    expect((await cancel(id)).status).toBe(200);
  });

  it("does not post again after a restart what was never stored as sent", async () => {
    const scene = makeScene();
    await scheduleDue(scene);
    const { posts, post, accept } = rememberPosts(scene);
    const write = vi
      .spyOn(reminders(), "updateOne")
      .mockRejectedValue(new Error("mongo down"));
    // More was said just before it than fits one page of messages.
    scene.channel.send.mockImplementationOnce(async (payload) => {
      for (let index = 0; index < 120; index++) post("chatter", STRANGER_ID);
      return accept(payload);
    });
    await deliverAt(scene, 2).catch(() => {});
    write.mockRestore();
    expect(posts).toHaveLength(121);

    expect(await deliverAt(scene, 30, await restarted())).toEqual({
      sent: 1,
      failed: 0,
      retrying: 0,
    });
    expect(scene.channel.send).toHaveBeenCalledTimes(1);
  });

  it("posts the second of two identical reminders when only the first got through", async () => {
    const scene = makeScene();
    await scheduleDue(scene, "drink water");
    await scheduleDue(scene, "drink water");
    const { posts, accept } = rememberPosts(scene);
    scene.channel.send
      .mockImplementationOnce(accept)
      .mockRejectedValueOnce(lostAnswer());
    expect(await deliverAt(scene, 2)).toEqual({
      sent: 1,
      failed: 0,
      retrying: 1,
    });

    expect(await deliverAt(scene, 10, await restarted())).toMatchObject({
      sent: 1,
    });
    expect(posts).toHaveLength(2);
    expect(reminders().documents.map((doc) => doc.sentMessageId)).toEqual(
      posts.map(({ id }) => id),
    );
  });

  it("gives up rather than post twice when it may not read the channel any more", async () => {
    const scene = makeScene();
    await scheduleDue(scene);
    const { posts, accept } = rememberPosts(scene);
    scene.channel.send.mockImplementationOnce(async (payload) => {
      await accept(payload);
      throw lostAnswer();
    });
    await deliverAt(scene, 2);
    scene.channel.grants[BOT_ID] = [ViewChannel, SendMessages];

    expect(await deliverAt(scene, 10, await restarted())).toEqual({
      sent: 0,
      failed: 1,
      retrying: 0,
    });
    expect(posts).toHaveLength(1);
    expect(reminders().documents[0].lastError).toBe(
      "Lupos could not check whether it was already posted.",
    );
  });

  it("sends again what Discord refused, in a channel it may not read", async () => {
    const scene = makeScene();
    await scheduleDue(scene);
    const { posts } = rememberPosts(scene);
    scene.channel.grants[BOT_ID] = [ViewChannel, SendMessages];
    scene.channel.send.mockRejectedValueOnce(refusal(20028, 429));
    expect(await deliverAt(scene, 2)).toMatchObject({ retrying: 1 });
    expect(await deliverAt(scene, 10)).toMatchObject({ sent: 1 });
    expect(posts).toHaveLength(1);
  });

  it("still doubts an earlier send when Discord refuses to look up the channel", async () => {
    const scene = makeScene();
    await scheduleDue(scene);
    const { posts, accept } = rememberPosts(scene);
    scene.channel.send.mockImplementationOnce(async (payload) => {
      await accept(payload);
      throw lostAnswer();
    });
    await deliverAt(scene, 2);
    const { channels } = scene.guild;
    const channel = channels.cache.get(CHANNEL_ID)!;
    channels.cache.delete(CHANNEL_ID);
    channels.fetch
      .mockRejectedValueOnce(refusal(20028, 429))
      .mockResolvedValue(channel);
    expect(await deliverAt(scene, 2.5)).toMatchObject({ retrying: 1 });
    expect(await deliverAt(scene, 10)).toMatchObject({ sent: 1 });
    expect(posts).toHaveLength(1);
  });

  it.each([
    ["Discord cannot be reached", lostAnswer()],
    ["Discord refuses to show the channel", refusal(50001, 403)],
  ])("waits, without sending or giving up, when %s", async (_why, error) => {
    const scene = makeScene();
    await scheduleDue(scene);
    rememberPosts(scene);
    scene.channel.send.mockRejectedValueOnce(lostAnswer());
    scene.channel.messages.fetch.mockRejectedValueOnce(error);
    await deliverAt(scene, 2);

    expect(await deliverAt(scene, 5)).toMatchObject({ retrying: 1 });
    expect(scene.channel.send).toHaveBeenCalledTimes(1);
    expect(await deliverAt(scene, 6)).toMatchObject({ sent: 1 });
  });
});

describe("deliverDueReminders when Discord is slow", () => {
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

  it("holds on to a reminder whose send outlasts its claim", async () => {
    const scene = makeScene();
    const id = await scheduleDue(scene);
    const { posts, accept } = rememberPosts(scene);
    let release!: () => void;
    scene.channel.send.mockImplementationOnce(async (payload) => {
      await new Promise<void>((resolve) => (release = resolve));
      return accept(payload);
    });
    const delivery = deliverAt(scene, 2);
    await vi.waitFor(() => expect(scene.channel.send).toHaveBeenCalled());

    await vi.advanceTimersByTimeAsync(8 * MINUTE);
    expect((await cancel(id)).status).toBe(409);
    expect(await deliverDueReminders(asClient(scene.client))).toMatchObject({
      sent: 0,
    });
    release();
    expect(await delivery).toMatchObject({ sent: 1 });
    expect(posts).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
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
