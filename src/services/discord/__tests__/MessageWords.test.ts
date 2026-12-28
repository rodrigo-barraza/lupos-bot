import { describe, expect, it } from "vitest";
import type { Message } from "discord.js";
import { visibleWords } from "../MessageWords.ts";

describe("visibleWords", () => {
  it("reads every text of the message, and of the one it forwards", () => {
    const embed = {
      author: { name: "author" },
      title: "title",
      description: null,
      footer: { text: "footer" },
      fields: [{ name: "name", value: "value" }],
    };
    const message = {
      content: "",
      embeds: [embed],
      poll: { question: { text: "question" }, answers: [{ text: "answer" }] },
      messageSnapshots: new Map([["1", { content: "forwarded", embeds: [] }]]),
    };
    expect(visibleWords(message as unknown as Message)).toEqual([
      "author",
      "title",
      "footer",
      "name",
      "value",
      "question",
      "answer",
      "forwarded",
    ]);
  });
});
