// ============================================================
// console.test.ts — what consoleLog prints, to the byte
// ============================================================
// "<" announces a function, ">" and "=" name the one that logged; each
// names its CALLER, so the function reading the stack must be consoleLog.
// ============================================================

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { consoleLog } from "../console.ts";
import TemporalHelpers from "../TemporalHelpers.ts";
import type { StyleOptions } from "../console.ts";

const TIME = "7:05:09 AM - ";
const RESET = "\x1b[0m";
const PLACE_START = `\n${RESET}\x1b[2m\x1b[3m\x1b[37m(`;
const PLACE_END = `)${RESET}`;

let printed: string[];

beforeEach(() => {
  printed = [];
  vi.spyOn(TemporalHelpers, "now").mockReturnValue(
    TemporalHelpers.fromMillis(Date.parse("2026-01-05T15:05:09Z")),
  );
  vi.spyOn(console, "info").mockImplementation((line: string) => {
    printed.push(line);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function sayHello(
  symbol: string,
  message?: string | null,
  styleOptions?: StyleOptions,
) {
  consoleLog(symbol, message, styleOptions);
}

/** The line with the place it was logged from cut out, and that place. */
function split(line: string) {
  const start = line.indexOf(PLACE_START);
  const end = line.indexOf(PLACE_END, start);
  return {
    text: `${line.slice(0, start)}<place>${line.slice(end + PLACE_END.length)}`,
    place: line.slice(start + PLACE_START.length, end),
  };
}

describe("consoleLog", () => {
  it("prints nothing without a symbol", () => {
    sayHello("", "hello");
    expect(printed).toEqual([]);
  });

  it("prints nothing when there is neither a message nor a caller to name", () => {
    sayHello("!", null);
    expect(printed).toEqual([]);
  });

  it("'<' puts the caller, the message and the place inside the style", () => {
    sayHello("<", "hello");
    const { text, place } = split(printed[0]);
    expect(text).toBe(`${TIME}\x1b[1;34m<sayHello\nhello<place>${RESET}`);
    expect(place).toMatch(/console\.test\.ts:\d+:\d+$/);
  });

  it.each([
    [">", "1;32"],
    ["=", "33"],
  ])("'%s' puts the place after the style", (symbol, code) => {
    sayHello(symbol, "hello");
    const { text, place } = split(printed[0]);
    expect(text).toBe(
      `${TIME}\x1b[${code}m${symbol}sayHello\nhello${RESET} <place>`,
    );
    expect(place).toMatch(/console\.test\.ts:\d+:\d+$/);
  });

  it("names the caller alone when there is no message", () => {
    sayHello("=");
    expect(split(printed[0]).text).toBe(
      `${TIME}\x1b[33m=sayHello${RESET} <place>`,
    );
  });

  it("names the owner of a renamed method, not the name it was called by", () => {
    class Speaker {
      declare _speak: () => void;
    }
    Speaker.prototype._speak = function speak() {
      consoleLog("=", "hello");
    };
    new Speaker()._speak();
    const { text, place } = split(printed[0]);
    expect(text).toBe(`${TIME}\x1b[33m=Speaker.speak\nhello${RESET} <place>`);
    expect(place).toMatch(/console\.test\.ts:\d+:\d+$/);
  });

  it("a caller without a name is its own place", () => {
    (() => consoleLog("=", "hello"))();
    const { text, place } = split(printed[0]);
    expect(text).toMatch(/=\S*console\.test\.ts:\d+:\d+\nhello/);
    expect(place).toBe("undefined");
  });

  it("'>!' is red, and other symbols carry no style and no caller", () => {
    sayHello(">!", "hello");
    sayHello("!", "hello");
    expect(printed).toEqual([
      `${TIME}\x1b[1;31m\nhello${RESET}`,
      `${TIME}\nhello`,
    ]);
  });

  it("orders the styles: text, colour, then the symbol's own", () => {
    sayHello("!", "hello", {
      subscript: true,
      superscript: true,
      doubleUnderline: true,
      crossedOut: true,
      rapidBlink: true,
      slowBlink: true,
      underline: true,
      italic: true,
      faint: true,
      bold: true,
      color: "Orange",
    });
    sayHello(">!", "hello", { italic: true, color: "cyan" });
    sayHello("!", "hello", { color: "mauve" });
    expect(printed).toEqual([
      `${TIME}\x1b[1;2;3;4;5;6;9;21;73;74;33m\nhello${RESET}`,
      `${TIME}\x1b[3;36;1;31m\nhello${RESET}`,
      `${TIME}\nhello`,
    ]);
  });
});
