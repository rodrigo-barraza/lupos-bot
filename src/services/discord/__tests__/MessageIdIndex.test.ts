// One document per message: the live bot only says when that is not so, and
// the repair keeps what any of the copies knows.

import type { Document } from "mongodb";
import { fakeArchive } from "#root/services/__tests__/support/fakeArchive.ts";

vi.mock("#root/wrappers/DiscordWrapper.ts", () => ({
  isMessageContentWithheld: () => false,
}));
vi.mock("#root/wrappers/MinioWrapper.ts", () => ({
  default: { isAvailable: () => true },
}));
vi.mock("#root/services/ScraperService.ts", () => ({ default: {} }));
vi.mock("#root/services/MongoService.ts", () => ({ default: {} }));
vi.mock("#root/utilities.ts", () => ({ default: {} }));

const { ensureUniqueMessageIds, repairUniqueMessageIds } =
  await import("../MessageIdIndex.ts");
const { mergeMessageCopies } = await import("../MessageCopies.ts");

const DELETED_AT = new Date("2026-05-01T00:00:00Z");
const signed = (signature: string) =>
  `https://cdn.discordapp.com/attachments/1/2/cat.png?ex=${signature}`;

/** Three copies that each know something the others do not. */
function conflictingCopies(): Document[] {
  return [
    {
      _id: "a",
      id: "1",
      content: "first words",
      editedTimestamp: null,
      attachments: [{ id: "2", url: signed("a") }],
      mediaArchive: { [signed("a")]: { publicUrl: "http://files/cat.png" } },
      reactions: ["old"],
      member: { nickname: "Tall" },
      isDeleted: true,
      deletedAt: DELETED_AT,
    },
    {
      _id: "b",
      id: "1",
      content: "edited words",
      editedTimestamp: 200,
      attachments: [{ id: "2", url: signed("b") }],
      reactions: [],
    },
    {
      _id: "c",
      id: "1",
      content: "",
      contentWithheld: true,
      editedTimestamp: 300,
      attachments: [],
      reactions: ["new"],
      member: null,
      isDeleted: true,
      deletedAt: new Date("2026-06-01T00:00:00Z"),
    },
  ];
}

const MERGED = {
  id: "1",
  content: "edited words",
  editedTimestamp: 200,
  attachments: [{ id: "2", url: "http://files/cat.png" }],
  mediaArchive: { [signed("a")]: { publicUrl: "http://files/cat.png" } },
  reactions: ["new"],
  member: { nickname: "Tall" },
  isDeleted: true,
  deletedAt: DELETED_AT,
};

/** An archive whose unique index cannot be built while copies stand. */
function archiveWith(...documents: Document[]) {
  const archive = fakeArchive();
  const messages = archive.docs("Messages");
  messages.push(...documents);
  const collection = archive.collection("Messages");
  collection.createIndex.mockImplementation(async () => {
    const ids = messages.map(({ id }) => id ?? null);
    if (new Set(ids).size === ids.length) return;
    throw Object.assign(new Error("E11000 dup key"), { code: 11000 });
  });
  return { ...archive, messages, collection };
}

beforeEach(() => {
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
});

afterEach(() => vi.restoreAllMocks());

describe("the live start", () => {
  it("removes no copy, but says how many ids have some and what merges them", async () => {
    const { mongo, messages } = archiveWith(
      ...conflictingCopies(),
      { _id: "d", id: "2" },
      { _id: "e", id: "2" },
      { _id: "f", id: "3" },
    );
    const before = structuredClone(messages);
    expect(await ensureUniqueMessageIds(mongo)).toBe(false);
    expect(messages).toEqual(before);
    const [line] = vi.mocked(console.error).mock.calls[0];
    expect(line).toContain("2 id(s) are stored more than once");
    expect(line).toContain("mode=delete:duplicates");
  });

  it("has its index when no copy stands in the way", async () => {
    const { mongo } = archiveWith({ _id: "a", id: "1" });
    expect(await ensureUniqueMessageIds(mongo)).toBe(true);
  });
});

describe("mergeMessageCopies", () => {
  it("keeps the deletion, the newest edit, the archived files and the newest reactions", () => {
    const copies = conflictingCopies();
    expect(mergeMessageCopies(copies)).toEqual(MERGED);
    expect(mergeMessageCopies(copies.toReversed())).toEqual(MERGED);
    // The copies are compared with what is stored before they go.
    expect(copies).toEqual(conflictingCopies());
  });

  it("says that content is withheld only while every copy lacks it", () => {
    const [, , withheld] = conflictingCopies();
    const merged = mergeMessageCopies([withheld, { ...withheld, _id: "d" }]);
    expect(merged).toHaveProperty("contentWithheld", true);
  });
});

describe("the repair", () => {
  it("merges the copies into the newest document and builds the index", async () => {
    const { mongo, messages } = archiveWith(...conflictingCopies(), {
      _id: "d",
      id: "2",
      content: "single",
    });
    await repairUniqueMessageIds(mongo);
    expect(messages).toEqual([
      { _id: "c", ...MERGED },
      { _id: "d", id: "2", content: "single" },
    ]);
    expect(await ensureUniqueMessageIds(mongo)).toBe(true);
  });

  it("says how many documents have no id, and does not try again in vain", async () => {
    const { mongo, messages, collection } = archiveWith(
      { _id: "a", id: "1" },
      { _id: "b", id: "1" },
      { _id: "c", id: null },
      { _id: "d" },
    );
    await expect(repairUniqueMessageIds(mongo)).rejects.toThrow(
      '2 documents in "Messages" have no message id',
    );
    expect(collection.createIndex).toHaveBeenCalledTimes(1);
    expect(messages.map(({ _id }) => _id)).toEqual(["b", "c", "d"]);
  });

  it("removes no copy when the merged document was not written", async () => {
    const { mongo, messages, collection } = archiveWith(...conflictingCopies());
    collection.replaceOne.mockRejectedValueOnce(new Error("refused"));
    await expect(repairUniqueMessageIds(mongo)).rejects.toThrow("refused");
    expect(messages).toEqual(conflictingCopies());

    collection.replaceOne.mockResolvedValue({ matchedCount: 0 });
    await expect(repairUniqueMessageIds(mongo)).rejects.toThrow("E11000");
    expect(messages).toEqual(conflictingCopies());
  });

  it("merges again a copy that changes before it is removed", async () => {
    const { mongo, messages, collection } = archiveWith(
      { _id: "a", id: "1", content: "said" },
      { _id: "b", id: "1", content: "said" },
    );
    const replace = collection.replaceOne.getMockImplementation();
    collection.replaceOne.mockImplementationOnce(async (...args) => {
      // Another process marks the copy that is about to go.
      Object.assign(messages[0], { isDeleted: true, deletedAt: DELETED_AT });
      return replace!(...args);
    });
    await repairUniqueMessageIds(mongo);
    expect(messages).toEqual([
      {
        _id: "b",
        id: "1",
        content: "said",
        isDeleted: true,
        deletedAt: DELETED_AT,
      },
    ]);
  });
});
