/**
 * LaughOnlyMessages.test.ts
 *
 * A listed member's laugh-only messages, and laughs with one word, are
 * deleted on arrival. These pin what counts as "nothing but laughing" and
 * as a laugh with one word (src/services/discord/LaughOnlyMessages.ts),
 * and that the delete wrapper keeps anything it should not touch.
 */
import { describe, it, expect, vi } from "vitest";
import {
  isLaughOnlyMessage,
  isLaughWithOneWord,
  isLaughMessage,
  deleteIfLaugh,
} from "#root/services/discord/LaughOnlyMessages.ts";
import {
  LAUGHS,
  LAUGHS_WITH_A_WORD,
  MIXED_LAUGHS,
  NOT_LAUGHS,
} from "./laughCases.ts";

describe("isLaughOnlyMessage", () => {
  it.each(LAUGHS)("matches a lone laugh: %j", (content) => {
    expect(isLaughOnlyMessage(content)).toBe(true);
  });

  it.each(MIXED_LAUGHS)(
    "matches laughs mixed with laughs and padding: %j",
    (content) => {
      expect(isLaughOnlyMessage(content)).toBe(true);
    },
  );

  it.each([...LAUGHS_WITH_A_WORD, ...NOT_LAUGHS])(
    "keeps anything that is not only a laugh: %j",
    (content) => {
      expect(isLaughOnlyMessage(content)).toBe(false);
    },
  );

  it("keeps a laugh that carries media", () => {
    expect(isLaughOnlyMessage("lol", { hasMedia: true })).toBe(false);
  });

  it("keeps null and undefined content", () => {
    expect(isLaughOnlyMessage(null)).toBe(false);
    expect(isLaughOnlyMessage(undefined)).toBe(false);
  });
});

describe("isLaughWithOneWord", () => {
  it.each(LAUGHS_WITH_A_WORD)(
    "matches a laugh with one word before or after it: %j",
    (content) => {
      expect(isLaughWithOneWord(content)).toBe(true);
    },
  );

  it.each([...LAUGHS, ...MIXED_LAUGHS, ...NOT_LAUGHS])(
    "keeps a bare laugh to isLaughOnlyMessage, and the rest: %j",
    (content) => {
      expect(isLaughWithOneWord(content)).toBe(false);
    },
  );

  it("keeps a laugh with a word that carries media", () => {
    expect(isLaughWithOneWord("what lmao", { hasMedia: true })).toBe(false);
  });

  it("keeps null and undefined content", () => {
    expect(isLaughWithOneWord(null)).toBe(false);
    expect(isLaughWithOneWord(undefined)).toBe(false);
  });
});

describe("isLaughMessage", () => {
  it.each([...LAUGHS, ...MIXED_LAUGHS, ...LAUGHS_WITH_A_WORD])(
    "takes a laugh, bare or with one word: %j",
    (content) => {
      expect(isLaughMessage(content)).toBe(true);
    },
  );

  it.each(NOT_LAUGHS)("keeps the rest: %j", (content) => {
    expect(isLaughMessage(content)).toBe(false);
  });
});

function fakeMessage(content: string, extra: Record<string, unknown> = {}) {
  return {
    id: "1",
    content,
    author: { id: "469535087114059776", tag: "someone" },
    attachments: new Map(),
    stickers: new Map(),
    delete: vi.fn().mockResolvedValue(undefined),
    ...extra,
  };
}

describe("deleteIfLaugh", () => {
  it("deletes a laugh-only message and reports it", async () => {
    const message = fakeMessage("lmao");
    await expect(deleteIfLaugh(message as never)).resolves.toBe(true);
    expect(message.delete).toHaveBeenCalledTimes(1);
  });

  it("deletes a laugh with one word", async () => {
    const message = fakeMessage("What lmao");
    await expect(deleteIfLaugh(message as never)).resolves.toBe(true);
    expect(message.delete).toHaveBeenCalledTimes(1);
  });

  it("keeps a message with words in it", async () => {
    const message = fakeMessage("lmao that was wild");
    await expect(deleteIfLaugh(message as never)).resolves.toBe(false);
    expect(message.delete).not.toHaveBeenCalled();
  });

  it("keeps a laugh with an attachment or a sticker", async () => {
    const withAttachment = fakeMessage("lol", {
      attachments: new Map([["a", {}]]),
    });
    const withSticker = fakeMessage("lol", { stickers: new Map([["s", {}]]) });
    await expect(deleteIfLaugh(withAttachment as never)).resolves.toBe(false);
    await expect(deleteIfLaugh(withSticker as never)).resolves.toBe(false);
    expect(withAttachment.delete).not.toHaveBeenCalled();
    expect(withSticker.delete).not.toHaveBeenCalled();
  });

  it("reports false when Discord refuses the delete", async () => {
    const message = fakeMessage("lol", {
      delete: vi.fn().mockRejectedValue(new Error("Missing Permissions")),
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(deleteIfLaugh(message as never)).resolves.toBe(false);
    log.mockRestore();
  });
});
