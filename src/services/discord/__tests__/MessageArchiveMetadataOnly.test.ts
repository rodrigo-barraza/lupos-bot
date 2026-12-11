import { beforeEach, describe, expect, it, vi } from "vitest";

// The archive keeps who posted where and when, never what a message says
// or carries: Lupos was granted Message Content (2026-12-11) on the answer
// that he stores no message content off-platform. A save or an edit writes
// no content field, so it neither stores new content nor blanks the copy
// an older document already holds.

vi.mock("#root/services/discord/transformers.ts", () => ({
  transformMessageRoot: vi.fn(() => ({
    id: "1558177010449129573",
    guildId: "609471635308937237",
    content: "raid at 7 or 9?",
    cleanContent: "raid at 7 or 9?",
    embeds: [{ title: "an embed" }],
    attachments: [{ url: "https://cdn.discordapp.com/a.png" }],
    components: [{ type: 1 }],
    poll: { question: "7 or 9?" },
    messageSnapshots: [{ content: "forwarded" }],
    reactions: [],
    editedAt: new Date(0),
    editedTimestamp: 0,
    pinned: false,
    member: null,
  })),
  transformReaction: vi.fn(),
}));

const archive = await import("../MessageArchive.ts");
const MessageArchive = archive.default;

const CONTENT_FIELDS = [
  "content",
  "cleanContent",
  "embeds",
  "attachments",
  "components",
  "poll",
  "messageSnapshots",
];

function fakeMongo() {
  const updateOne = vi.fn();
  const mongo = { db: () => ({ collection: () => ({ updateOne }) }) };
  return { mongo: mongo as never, updateOne };
}

const message = { id: "1558177010449129573" } as never;

beforeEach(() => {
  vi.clearAllMocks();
});

describe("metadataOf", () => {
  it("keeps the message's metadata and none of its content", () => {
    const document = archive.metadataOf(message);
    for (const field of CONTENT_FIELDS)
      expect(document).not.toHaveProperty(field);
    expect(document).toMatchObject({
      id: "1558177010449129573",
      guildId: "609471635308937237",
      editedTimestamp: 0,
    });
  });
});

describe("saveMessageToMongo", () => {
  it("writes no content on insert or update", async () => {
    const { mongo, updateOne } = fakeMongo();
    await MessageArchive.saveMessageToMongo(message, mongo);
    const [, { $set, $setOnInsert }] = updateOne.mock.calls[0];
    for (const field of CONTENT_FIELDS) {
      expect($set).not.toHaveProperty(field);
      expect($setOnInsert).not.toHaveProperty(field);
    }
    expect($set).toHaveProperty("reactions");
    expect($setOnInsert).toHaveProperty("guildId");
  });
});

describe("updateMessageInMongo", () => {
  it("records the edit and writes no content", async () => {
    const { mongo, updateOne } = fakeMongo();
    await MessageArchive.updateMessageInMongo(message, mongo);
    const update = updateOne.mock.calls[0][1].$set;
    for (const field of CONTENT_FIELDS)
      expect(update).not.toHaveProperty(field);
    expect(update).toHaveProperty("editedTimestamp");
  });
});
