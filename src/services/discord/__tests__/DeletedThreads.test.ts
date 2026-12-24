import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Collection } from "mongodb";
import { createFakeDb } from "#root/services/__tests__/support/fakeMongo.ts";
import {
  isDeletedThread,
  readDeletedThreadIds,
  recordDeletedThread,
} from "../DeletedThreads.ts";
import { countArchivedMessages } from "../MessageStats.ts";

const db = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("#root/services/MongoService.ts", () => ({
  default: { getDb: () => db.current },
}));

let fake: ReturnType<typeof createFakeDb>;
beforeEach(() => {
  db.current = fake = createFakeDb();
});

it("lists a deleted thread, and marks what was written in it", async () => {
  const messages = fake.collection("Messages");
  const deletedAt = new Date(5);
  messages.documents.push(
    { id: "1", guildId: "1", channelId: "22" },
    { id: "2", guildId: "1", channelId: "22", isDeleted: true, deletedAt },
    { id: "3", guildId: "1", channelId: "23" },
  );
  await recordDeletedThread("1", "22");
  await recordDeletedThread("1", "22");
  expect(await readDeletedThreadIds("1")).toEqual(["22"]);
  expect(await readDeletedThreadIds("2")).toEqual([]);
  expect(await isDeletedThread("22")).toBe(true);
  expect(await isDeletedThread("23")).toBe(false);
  expect(messages.documents).toEqual([
    expect.objectContaining({ isDeleted: true, deletedAt: expect.any(Date) }),
    expect.objectContaining({ isDeleted: true, deletedAt }),
    { id: "3", guildId: "1", channelId: "23" },
  ]);
});

it("lists the thread before it marks the messages", async () => {
  const mark = vi
    .spyOn(fake.collection("Messages"), "updateMany")
    .mockImplementation(async () => {
      expect(await isDeletedThread("22")).toBe(true);
      throw new Error("no primary");
    });
  await expect(recordDeletedThread("1", "22")).rejects.toThrow("no primary");
  expect(mark).toHaveBeenCalled();
  expect(await isDeletedThread("22")).toBe(true);
});

describe("the archive's total leaves out what a deleted thread holds", () => {
  const total = () =>
    countArchivedMessages(fake.collection("Messages") as unknown as Collection);

  beforeEach(() => {
    fake
      .collection("Messages")
      .documents.push(
        { id: "1", guildId: "1", channelId: "22" },
        { id: "2", guildId: "1", channelId: "22", isDeleted: true },
        { id: "3", guildId: "1", channelId: "23" },
        { id: "4", guildId: "2", channelId: "24" },
      );
  });

  it("also what was saved after the thread was marked", async () => {
    expect(await total()).toBe(3);
    await recordDeletedThread("1", "22");
    expect(await total()).toBe(2);
    const late = { id: "5", guildId: "1", channelId: "22" };
    await fake.collection("Messages").insertOne(late);
    expect(await total()).toBe(2);
  });

  it("also what could not be marked", async () => {
    const noPrimary = new Error("no primary");
    vi.spyOn(fake.collection("Messages"), "updateMany").mockRejectedValue(
      noPrimary,
    );
    await expect(recordDeletedThread("1", "22")).rejects.toThrow(noPrimary);
    expect(await total()).toBe(2);
  });
});
