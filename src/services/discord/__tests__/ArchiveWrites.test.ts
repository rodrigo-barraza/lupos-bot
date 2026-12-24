// The archive's promises: writes about one message stay in order, a stall
// loses nothing, and a deletion outlives any write that lands after it.

import { MongoServerError } from "mongodb";
import { fakeArchive } from "#root/services/__tests__/support/fakeArchive.ts";
import {
  archiveStalledSinceMs,
  inMessageOrder,
  keptWriteCount,
  markMessagesDeleted,
  MAX_KEPT_WRITES,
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
    const slowSave = inMessageOrder("1", async () => {
      await new Promise<void>((resolve) => (finishSave = resolve));
      done.push("save");
      throw new Error("refused");
    });
    const edit = inMessageOrder("1", async () => done.push("edit"));
    await inMessageOrder("2", async () => done.push("other message"));
    expect(done).toEqual(["other message"]);

    finishSave();
    await expect(slowSave).rejects.toThrow("refused");
    await edit;
    expect(done).toEqual(["other message", "save", "edit"]);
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
    void inMessageOrder("2", async () => {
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

  it("keeps a deletion through a stall", async () => {
    const archive = fakeArchive();
    archive.docs("Messages").push({ id: "1" });
    archive.state.down = true;
    expect(await markMessagesDeleted(archive.mongo, ["1"])).toBe(0);
    archive.state.down = false;
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    expect(archive.docs("Messages")[0]).toHaveProperty("isDeleted", true);
  });
});
