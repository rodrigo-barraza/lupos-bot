// A long reply cut into messages: what stays whole, and where the cut falls.

import { clipped, replyChunks } from "../ReplyChunks.ts";

describe("replyChunks", () => {
  it("never cuts a reply inside a spoiler", () => {
    const chunks = replyChunks(`${"x".repeat(1995)}||Bruce Wayne||`, 2000);
    expect(chunks).toEqual(["x".repeat(1995), "||Bruce Wayne||"]);
  });

  it("never splits a delimiter's two bars across the cut", () => {
    const chunks = replyChunks(`${"x".repeat(1999)}||secret||`, 2000);
    expect(chunks).toEqual(["x".repeat(1999), "||secret||"]);
  });

  it("closes and reopens a spoiler longer than a message", () => {
    const chunks = replyChunks(`||${"s".repeat(2500)}||`, 2000);
    expect(chunks).toHaveLength(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(2000);
      expect(chunk.startsWith("||") && chunk.endsWith("||")).toBe(true);
    }
  });

  it("reads bars inside code as code, not a spoiler", () => {
    const chunks = replyChunks(`\`a || b\` ${"y".repeat(2100)}`, 2000);
    expect(chunks.map((chunk) => chunk.length)).toEqual([2000, 109]);
  });

  it("closes a code block at the cut and reopens it in the next message", () => {
    const line = "a || b; // and more of the same\n";
    const code = "```js\n" + line.repeat(100) + "```";
    const chunks = replyChunks(`Here it is:\n${code}\nthat's all`, 2000);
    expect(chunks[0]).toBe("Here it is:\n");
    const blocks = chunks.slice(1);
    expect(blocks).toHaveLength(2);
    for (const block of blocks) {
      expect(block.length).toBeLessThanOrEqual(2000);
      expect(block).toMatch(/^```js\n(?:a \|\| b; .*\n)+```/);
    }
    expect(blocks[1].endsWith("```\nthat's all")).toBe(true);
  });

  it("keeps a code block that fits one message whole", () => {
    const code = "```\n" + "one line\n".repeat(100) + "```";
    const chunks = replyChunks("word ".repeat(300) + code, 2000);
    expect(chunks).toEqual(["word ".repeat(300), code]);
  });

  it("cuts at a blank line, else a line, else a space", () => {
    const words = "word ".repeat(300).trim();
    const second = "next ".repeat(300).trim();
    for (const pause of ["\n\n", "\n", " "]) {
      const chunks = replyChunks(
        `${words}${pause}${"x".repeat(450)} ${second}`,
        1510,
      );
      expect(chunks[0]).toBe(`${words}${pause}`);
    }
  });

  it("never cuts inside a link or a Discord token", () => {
    for (const whole of [
      `https://example.com/${"path/".repeat(20)}`,
      "<@124296008548089858>",
      "[the page](https://example.com/page)",
      "[the page](https://example.com/page_(wolf))",
      "<https://example.org/page>",
    ]) {
      const lead = `${"x".repeat(1990)}`;
      expect(replyChunks(`${lead}${whole} end`, 2000)).toEqual([
        lead,
        `${whole} end`,
      ]);
    }
  });

  it("never splits an emoji's surrogate pair", () => {
    const chunks = replyChunks(`${"x".repeat(1999)}🐺 tail`, 2000);
    expect(chunks[0]).toBe("x".repeat(1999));
    expect(chunks[1].startsWith("🐺")).toBe(true);
  });

  it.each(["👍🏽", "🇨🇦", "👩‍💻", "e\u0301"])(
    "never splits %s, wherever in it the limit falls",
    (character) => {
      for (let inside = 1; inside < character.length; inside++) {
        const lead = "x".repeat(2000 - inside);
        expect(replyChunks(`${lead}${character} tail`, 2000)).toEqual([
          lead,
          `${character} tail`,
        ]);
      }
    },
  );

  it("still cuts a character longer than a message", () => {
    const chunks = replyChunks(`e${"\u0301".repeat(2500)}`, 2000);
    expect(chunks.map((chunk) => chunk.length)).toEqual([2000, 501]);
  });

  it("gets to the end of a code block whose first line fills a message", () => {
    const text = `\`\`\`${"a".repeat(495)}\n${"code ".repeat(200)}`;
    for (const chunk of replyChunks(text, 499)) {
      expect(chunk.length).toBeLessThanOrEqual(499);
    }
    expect(clipped(text, 500).length).toBeLessThanOrEqual(500);
  });

  it("keeps a spoiler hidden whose code block has a very long first line", () => {
    const code = `\`\`\`${"a".repeat(1100)}\n${"code ".repeat(400)}\n\`\`\``;
    const [, second] = replyChunks(`||${code}||`, 2000);
    expect(second).toMatch(/^\|\|```\n/);
    expect(second).toMatch(/\|\|$/);
  });

  it("gets to the end however little fits a message", () => {
    const text = `||\`\`\`js\n${"let x;\n".repeat(9)}\`\`\`🐺|| end`;
    for (let limit = 2; limit < 40; limit++) {
      for (const chunk of replyChunks(text, limit)) {
        expect(chunk.length).toBeLessThanOrEqual(limit);
      }
      expect(clipped(text, limit).length).toBeLessThanOrEqual(limit);
    }
  });

  it("cuts at the limit when no spoiler is open there", () => {
    const chunks = replyChunks(`||a|| ${"y".repeat(2100)}`, 2000);
    expect(chunks.map((chunk) => chunk.length)).toEqual([2000, 106]);
  });
});
