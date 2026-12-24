import { describe, expect, it } from "vitest";
import { WordCounter, extractWords, isBotRequest } from "../WordCounter.ts";

const BOT_ID = "300000000000000099";

describe("extractWords", () => {
  it.each([
    ["mañana en el café con müller", ["mañana", "café", "con", "müller"]],
    ["привет мир", ["привет", "мир"]],
    ["안녕하세요 친구", ["안녕하세요", "친구"]],
    ["今日は天気", ["今日", "天気"]],
  ])("keeps the words of any script: %s", (content, words) => {
    expect(extractWords(content)).toEqual(words);
  });

  it("treats a curly apostrophe like a straight one, and both as filler", () => {
    expect(extractWords("I don’t think that’s rock’n’roll")).toEqual([
      "think",
      "rock'n'roll",
    ]);
    expect(extractWords("they're can't y'all we've dont")).toEqual([]);
  });

  it("leaves out links, mentions, emoji and bare numbers", () => {
    expect(
      extractWords(
        "look https://tenor.com/view/cat-gif www.example.org youtube.com/watch?v=abc <@123> <#456> <:pog:789> <t:1700000000:R> 2024 pizza",
      ),
    ).toEqual(["look", "pizza"]);
  });

  it.each([
    "github.dev",
    "example.co.uk",
    "loja.com.br",
    "tienda.com.br/ofertas",
    "maps.app",
    "ridewithgps.me/route",
    "claude.ai",
    "cbc.ca",
    "spiegel.de",
    "lemonde.fr",
  ])("a link typed without https:// gives no words: %s", (link) => {
    expect(extractWords(`visit ${link}, pizza`)).toEqual(["visit", "pizza"]);
  });

  it("two sentences without a space between them are no link", () => {
    expect(extractWords("wait.what happened")).toEqual(["wait", "happened"]);
  });

  it("drops quotes and hyphens around a word, not inside it", () => {
    expect(extractWords("'hello' --pizza-- well-known")).toEqual([
      "hello",
      "pizza",
      "well-known",
    ]);
  });
});

describe("isBotRequest", () => {
  it.each(["!roll 20", "draw me a cat", `<@${BOT_ID}> hi`])(
    "%s is for a bot",
    (content) => expect(isBotRequest(content, BOT_ID)).toBe(true),
  );

  it("a message to somebody else is not", () => {
    expect(isBotRequest("<@1> pizza tonight?", BOT_ID)).toBe(false);
  });
});

describe("WordCounter", () => {
  it("counts a word that is also a property of every object", () => {
    const counter = new WordCounter();
    counter.add("constructor constructor toString");
    expect(counter.top(10)).toEqual([
      { text: "constructor", value: 2 },
      { text: "tostring", value: 1 },
    ]);
  });

  it("says how many messages the words came from", () => {
    const counter = new WordCounter(BOT_ID);
    const wordless = ["", null, "!play pizza", "https://a.test/pizza", "<@1>"];
    for (const content of ["pizza", "pizza oven", "ok", ...wordless]) {
      counter.add(content);
    }
    expect(counter.messages).toBe(2);
    expect(counter.top(1)).toEqual([{ text: "pizza", value: 2 }]);
  });
});
