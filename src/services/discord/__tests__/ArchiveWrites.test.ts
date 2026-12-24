// The archive's promises: writes about one message stay in order, a stall
// loses nothing, and a deletion outlives any write that lands after it.

import { MongoServerError } from "mongodb";
import { fakeArchive } from "#root/services/__tests__/support/fakeArchive.ts";
import {
  archiveStalledSinceMs,
  DELETION_MEMORY_MS,
  inMessageOrder,
  keptWriteCount,
  markMessagesDeleted,
  MAX_KEPT_WRITES,
  oldestRunningWriteMs,
  remarkDeleted,
  retryKeptWrites,
  settleArchiveWrites,
  takeLostWriteCount,
  writeOrKeep,
} from "../ArchiveWrites.ts";

const RETRY_DELAY_MS = 15_000;

const save = (archive: ReturnType<typeof fakeArchive>, id: string) =>
  writeOrKeep(`Message ${id}`, () =>
    archive
      .collection("Messages")
      .updateOne({ id }, { $set: { content: id } }, { upsert: true }),
  );

const savedIds = (archive: ReturnType<typeof fakeArchive>) =>
  archive.docs("Messages").map(({ id }) => id);

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  // A retry left waiting would hold its place in a clock that is gone.
  await vi.runOnlyPendingTimersAsync();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("inMessageOrder", () => {
  it("runs the tasks of one message one after another, failures included", async () => {
    const done: string[] = [];
    let finishSave = () => {};
    const slowSave = inMessageOrder(["1"], async () => {
      await new Promise<void>((resolve) => (finishSave = resolve));
      done.push("save");
      throw new Error("refused");
    });
    const page = inMessageOrder(["2", "1"], async () => done.push("page"));
    const edit = inMessageOrder(["1"], async () => done.push("edit"));
    await inMessageOrder(["3"], async () => done.push("other message"));
    expect(done).toEqual(["other message"]);

    finishSave();
    await expect(slowSave).rejects.toThrow("refused");
    await Promise.all([page, edit]);
    expect(done).toEqual(["other message", "save", "page", "edit"]);
  });

  it("tells since when the longest running write runs", async () => {
    expect(oldestRunningWriteMs()).toBeNull();
    const startedMs = Date.now();
    let finish = () => {};
    const slow = inMessageOrder(
      ["1"],
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    vi.setSystemTime(startedMs + 60_000);
    await inMessageOrder(["2"], async () => {});
    expect(oldestRunningWriteMs()).toBe(startedMs);
    finish();
    await slow;
    expect(oldestRunningWriteMs()).toBeNull();
  });
});

describe("writeOrKeep", () => {
  it("keeps what a stalled Mongo did not take and lands it in order", async () => {
    const archive = fakeArchive();
    archive.state.down = true;
    expect(await save(archive, "1")).toBe(false);
    const callsWhileDown = archive.state.calls;
    // The second lines up behind the first instead of waiting on Mongo too.
    expect(await save(archive, "2")).toBe(false);
    expect(archive.state.calls).toBe(callsWhileDown);
    expect(keptWriteCount()).toBe(2);
    expect(archiveStalledSinceMs()).toBe(Date.now());

    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    expect(keptWriteCount()).toBe(2);

    archive.state.down = false;
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    expect(savedIds(archive)).toEqual(["1", "2"]);
    expect(keptWriteCount()).toBe(0);
    expect(archiveStalledSinceMs()).toBeNull();
    expect(await save(archive, "3")).toBe(true);
  });

  it("throws what Mongo refused, and never tries it again", async () => {
    const refused = new MongoServerError({ message: "bad document" });
    await expect(
      writeOrKeep("Message 1", () => Promise.reject(refused)),
    ).rejects.toBe(refused);
    expect(keptWriteCount()).toBe(0);
  });

  it("lets go of the oldest past the bound, and says how many", async () => {
    const archive = fakeArchive();
    archive.state.down = true;
    for (let id = 0; id < MAX_KEPT_WRITES + 2; id++) {
      await save(archive, String(id));
    }
    expect(keptWriteCount()).toBe(MAX_KEPT_WRITES);
    archive.state.down = false;
    await retryKeptWrites();
    expect(savedIds(archive)).toHaveLength(MAX_KEPT_WRITES);
    expect(savedIds(archive)[0]).toBe("2");
    expect(takeLostWriteCount()).toBe(2);
    expect(takeLostWriteCount()).toBe(0);
  });

  it("settles the running and the kept writes for a shutdown", async () => {
    const archive = fakeArchive();
    archive.state.down = true;
    await save(archive, "1");
    archive.state.down = false;
    void inMessageOrder(["2"], async () => {
      await Promise.resolve();
      await save(archive, "2");
    });
    await settleArchiveWrites();
    expect(savedIds(archive)).toEqual(["1", "2"]);
  });
});

describe("markMessagesDeleted", () => {
  it("marks by id alone and leaves an earlier deletion's date", async () => {
    const archive = fakeArchive();
    const earlier = new Date(0);
    archive
      .docs("Messages")
      .push({ id: "1" }, { id: "2", isDeleted: true, deletedAt: earlier });
    expect(await markMessagesDeleted(archive.mongo, ["1", "2", "3"])).toBe(1);
    expect(archive.docs("Messages")).toEqual([
      { id: "1", isDeleted: true, deletedAt: new Date() },
      { id: "2", isDeleted: true, deletedAt: earlier },
    ]);
  });

  it("marks a message whose save lands after its deletion", async () => {
    const archive = fakeArchive();
    await markMessagesDeleted(archive.mongo, ["late-1"]);
    archive.docs("Messages").push({ id: "late-1" }, { id: "alive" });
    await remarkDeleted(archive.mongo, ["late-1", "alive"]);
    const [late, alive] = archive.docs("Messages");
    expect(late).toHaveProperty("isDeleted", true);
    expect(alive).not.toHaveProperty("isDeleted");
  });

  it("keeps a deletion through a stall, however many writes follow it", async () => {
    const archive = fakeArchive();
    archive.docs("Messages").push({ id: "purged" });
    archive.state.down = true;
    expect(await markMessagesDeleted(archive.mongo, ["purged"])).toBe(0);
    for (let id = 0; id <= MAX_KEPT_WRITES; id++) {
      await save(archive, String(id));
    }
    expect(keptWriteCount()).toBe(MAX_KEPT_WRITES + 1);
    archive.state.down = false;
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    expect(archive.docs("Messages")[0]).toHaveProperty("isDeleted", true);
    expect(keptWriteCount()).toBe(0);
    expect(takeLostWriteCount()).toBe(1);
  });

  it("remembers a deletion for as long as an earlier save still waits", async () => {
    const archive = fakeArchive();
    archive.state.down = true;
    await markMessagesDeleted(archive.mongo, ["late-2"]);
    await writeOrKeep("Message late-2", async () => {
      await archive
        .collection("Messages")
        .updateOne({ id: "late-2" }, { $set: {} }, { upsert: true });
      await remarkDeleted(archive.mongo, ["late-2"]);
    });
    vi.setSystemTime(Date.now() + 2 * DELETION_MEMORY_MS);
    await markMessagesDeleted(archive.mongo, ["another"]);
    archive.state.down = false;
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    expect(archive.docs("Messages")).toMatchObject([
      { id: "late-2", isDeleted: true },
    ]);
  });

  it("forgets a deletion a day later when nothing waits", async () => {
    const archive = fakeArchive();
    await markMessagesDeleted(archive.mongo, ["old"]);
    vi.setSystemTime(Date.now() + DELETION_MEMORY_MS + 1);
    await markMessagesDeleted(archive.mongo, ["new"]);
    archive.docs("Messages").push({ id: "old" }, { id: "new" });
    await remarkDeleted(archive.mongo, ["old", "new"]);
    expect(archive.docs("Messages").map((doc) => doc.isDeleted)).toEqual([
      undefined,
      true,
    ]);
  });

  it("is waited for by a shutdown while it is being written", async () => {
    const archive = fakeArchive();
    let finish = () => {};
    archive.collection("Messages").updateMany.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve({ modifiedCount: 1 });
      }),
    );
    void markMessagesDeleted(archive.mongo, ["1"]);
    let settled = false;
    const settling = settleArchiveWrites().then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBe(false);
    finish();
    await settling;
  });

  it("is waited for by a shutdown also when a retry already took the last one", async () => {
    const archive = fakeArchive();
    archive.docs("Messages").push({ id: "purged" });
    archive.state.down = true;
    await markMessagesDeleted(archive.mongo, ["purged"]);
    archive.state.down = false;
    let finish = () => {};
    archive.collection("Messages").updateMany.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve({ modifiedCount: 1 });
      }),
    );
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    expect(keptWriteCount()).toBe(1);
    let settled = false;
    const settling = settleArchiveWrites().then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBe(false);
    finish();
    await settling;
    expect(keptWriteCount()).toBe(0);
  });

  it("is tried again after a refusal, and holds no other write up", async () => {
    const archive = fakeArchive();
    archive.docs("Messages").push({ id: "gone" });
    const refused = new MongoServerError({ message: "not now" });
    const { updateMany } = archive.collection("Messages");
    updateMany.mockRejectedValueOnce(refused).mockRejectedValueOnce(refused);
    await expect(markMessagesDeleted(archive.mongo, ["gone"])).rejects.toBe(
      refused,
    );
    expect(archiveStalledSinceMs()).toBeNull();
    expect(await save(archive, "other")).toBe(true);
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    expect(keptWriteCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    expect(archive.docs("Messages")[0]).toHaveProperty("isDeleted", true);
    expect(keptWriteCount()).toBe(0);
  });
});
