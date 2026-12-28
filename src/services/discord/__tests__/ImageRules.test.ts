import { describe, expect, it, vi } from "vitest";

import {
  ensureImageRulesIndexes,
  type ImageRulesRecord,
  imageRulesContext,
  isImageRules,
  mergeRules,
  rulesFromToolResults,
  rulesForUploads,
  sha256Of,
  uploadHashesOf,
} from "#root/services/discord/ImageRules.ts";

const knight = {
  creatorUserId: "111111111111111111",
  subjects: [
    {
      name: "knight",
      properties: [{ rule: "his neck cannot be cut by anything" }],
    },
  ],
};
const dragon = {
  creatorUserId: "222222222222222222",
  subjects: [
    { name: "dragon", properties: [{ rule: "its scales reflect fire" }] },
    { name: "Knight", properties: [{ rule: "his armour is paper" }] },
  ],
};

function record(messageId: string, rules = knight): ImageRulesRecord {
  return {
    messageId,
    guildId: null,
    channelId: "1",
    sha256: null,
    rules,
    parentMessageIds: [],
    createdAt: new Date(0),
  };
}

describe("ImageRules", () => {
  it("builds the file index also when the message index fails", async () => {
    const createIndex = vi
      .fn(async () => "sha256_1")
      .mockRejectedValueOnce(new Error("message index refused"));
    const mongo = { db: () => ({ collection: () => ({ createIndex }) }) };
    await expect(ensureImageRulesIndexes(mongo as never)).rejects.toThrow(
      "message index refused",
    );
    expect(createIndex).toHaveBeenCalledWith({ sha256: 1 }, { sparse: true });
  });

  it("merges a remix's rules, the first source winning a shared subject and the creator", () => {
    const merged = mergeRules([knight, dragon])!;
    expect(merged.creatorUserId).toBe(knight.creatorUserId);
    expect(merged.subjects.map((subject) => subject.name)).toEqual([
      "knight",
      "dragon",
    ]);
    expect(merged.subjects[0].properties[0].rule).toBe(
      "his neck cannot be cut by anything",
    );
    expect(mergeRules([])).toBeNull();
  });

  it("makes an edit context from any ruled source, else a create context from the words", () => {
    expect(
      imageRulesContext([record("10"), record("10")], "cut his neck"),
    ).toEqual({
      mode: "edit",
      rules: knight,
      sourceMessageIds: ["10"],
    });
    expect(
      imageRulesContext([], "draw a knight whose neck cannot be cut"),
    ).toEqual({
      mode: "create",
      creatorWords: "draw a knight whose neck cannot be cut",
    });
    expect(imageRulesContext([], "   ")).toBeNull();
  });

  it("reads the rules of the turn's last generate_image result only", () => {
    expect(
      rulesFromToolResults([
        { name: "generate_image", result: { imageRules: knight } },
        { name: "describe_image", result: { imageRules: dragon } },
        { name: "generate_image", result: { success: true } },
      ]),
    ).toEqual(knight);
    expect(rulesFromToolResults(undefined)).toBeNull();
  });

  it("accepts only the rules shape", () => {
    expect(isImageRules(knight)).toBe(true);
    expect(isImageRules({ subjects: [] })).toBe(false);
    expect(
      isImageRules({ subjects: [{ name: "x", properties: [{ rule: 4 }] }] }),
    ).toBe(false);
  });

  it("hashes bytes the same way for the posted and the re-uploaded file", () => {
    expect(sha256Of(Buffer.from("png"))).toBe(
      sha256Of(new Uint8Array([112, 110, 103])),
    );
  });

  it("finds a posted picture again by the file somebody uploads", async () => {
    const upload = (contentType: string, url: string, size = 3) => ({
      contentType,
      url,
      size,
    });
    const message = {
      attachments: new Map([
        ["1", upload("video/mp4", "clip")],
        ["2", upload("image/png", "huge", 1e9)],
        ["3", upload("image/png", "gone")],
        ["4", upload("image/png", "png")],
      ]),
    };
    const hashes = await uploadHashesOf(message as never, async (url) =>
      url === "gone" ? null : Buffer.from(url),
    );
    expect(hashes).toEqual([sha256Of(Buffer.from("png"))]);
    const find = vi.fn(() => ({ toArray: async () => [record("1")] }));
    const mongo = { db: () => ({ collection: () => ({ find }) }) } as never;
    expect(await rulesForUploads(mongo, [])).toEqual([]);
    expect(find).not.toHaveBeenCalled();
    expect(await rulesForUploads(mongo, hashes)).toEqual([record("1")]);
    expect(find).toHaveBeenCalledExactlyOnceWith({ sha256: { $in: hashes } });
  });
});
