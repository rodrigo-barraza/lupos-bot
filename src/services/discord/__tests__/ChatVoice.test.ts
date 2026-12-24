// The em-dash, the tell members mock, never reaches the channel; code and
// links keep every character.

import { describe, expect, it } from "vitest";

import { withoutEmDashes } from "../ChatVoice.ts";

describe("his replies' em-dashes", () => {
  it("become commas in prose", () => {
    expect(withoutEmDashes("you again — great, my favorite idiot")).toBe(
      "you again, great, my favorite idiot",
    );
    expect(withoutEmDashes("rank one—kvz")).toBe("rank one, kvz");
  });

  it("trail off at the end of a line instead of dangling", () => {
    expect(withoutEmDashes("i was going to say —\nnever mind")).toBe(
      "i was going to say...\nnever mind",
    );
  });

  it("are left alone inside code and links", () => {
    const text =
      "fine — here: `a — b` and <https://x.com/a—b>\n```\nx — y\n```";
    expect(withoutEmDashes(text)).toBe(
      "fine, here: `a — b` and <https://x.com/a—b>\n```\nx — y\n```",
    );
  });

  it("keep the spaces around code and links they sit beside", () => {
    expect(withoutEmDashes("try `/help` — it works")).toBe(
      "try `/help`, it works",
    );
    expect(withoutEmDashes("<https://x.com> — read it")).toBe(
      "<https://x.com>, read it",
    );
  });

  it("go from what is stuck to the end of a labelled link", () => {
    expect(withoutEmDashes("[a](https://x.com/a—b)—read it")).toBe(
      "[a](https://x.com/a—b), read it",
    );
  });

  it("leave a reply without any untouched", () => {
    expect(withoutEmDashes("no dashes here")).toBe("no dashes here");
  });
});
