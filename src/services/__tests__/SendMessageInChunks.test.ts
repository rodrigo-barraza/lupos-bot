import { describe, it, expect, vi, afterEach } from "vitest";
import DiscordUtilityService from "../DiscordUtilityService.ts";
import type { Message } from "discord.js";

/**
 * Tests for the final hop of every bot reply: sendMessageInChunks.
 * Covers Discord's 2000-char chunking, attachment placement on the
 * last chunk, and the media-only path.
 */

interface SentPayload {
  content?: string;
  files?: { attachment: Buffer; name: string; description: string }[];
}

function makeFakeMessage() {
  const sent: SentPayload[] = [];
  const replied: SentPayload[] = [];
  const message = {
    channel: {
      send: vi.fn(async (payload: SentPayload) => {
        sent.push(payload);
        return { id: `sent-${sent.length}` };
      }),
    },
    reply: vi.fn(async (payload: SentPayload) => {
      replied.push(payload);
      return { id: `replied-${replied.length}` };
    }),
  };
  return { message: message as unknown as Message, sent, replied };
}

describe("sendMessageInChunks", () => {
  it("replies once for a short message", async () => {
    const { message, replied } = makeFakeMessage();
    await DiscordUtilityService.sendMessageInChunks(
      "reply",
      message,
      "hello world",
      null,
      null,
    );
    expect(replied).toHaveLength(1);
    expect(replied[0].content).toBe("hello world");
    expect(replied[0].files).toEqual([]);
  });

  it("splits long text into 2000-char chunks preserving all content", async () => {
    const { message, replied } = makeFakeMessage();
    const text = "a".repeat(2000) + "b".repeat(2000) + "c".repeat(500);
    await DiscordUtilityService.sendMessageInChunks(
      "reply",
      message,
      text,
      null,
      null,
    );
    expect(replied).toHaveLength(3);
    expect(replied[0].content).toBe("a".repeat(2000));
    expect(replied[1].content).toBe("b".repeat(2000));
    expect(replied[2].content).toBe("c".repeat(500));
    expect(replied.map((r) => r.content).join("")).toBe(text);
  });

  it("splits text exactly at the boundary without an empty trailing chunk", async () => {
    const { message, replied } = makeFakeMessage();
    await DiscordUtilityService.sendMessageInChunks(
      "reply",
      message,
      "x".repeat(4000),
      null,
      null,
    );
    expect(replied).toHaveLength(2);
    expect(replied.every((r) => r.content?.length === 2000)).toBe(true);
  });

  it("returns the first message and all sent messages of a multi-chunk reply", async () => {
    const { message } = makeFakeMessage();
    const result = await DiscordUtilityService.sendMessageInChunks(
      "reply",
      message,
      "y".repeat(4500),
      null,
      null,
    );
    expect(result.firstMessage).toEqual({ id: "replied-1" });
    expect(result.sentMessages.map((m: { id: string }) => m.id)).toEqual([
      "replied-1",
      "replied-2",
      "replied-3",
    ]);
  });

  it("attaches the image only to the last chunk", async () => {
    const { message, replied } = makeFakeMessage();
    const imageBuffer = Buffer.from("fake-png-bytes");
    await DiscordUtilityService.sendMessageInChunks(
      "reply",
      message,
      "z".repeat(2500),
      imageBuffer,
      "a cool drawing",
    );
    expect(replied).toHaveLength(2);
    expect(replied[0].files).toEqual([]);
    expect(replied[1].files).toHaveLength(1);
    expect(replied[1].files![0].attachment).toBe(imageBuffer);
    expect(replied[1].files![0].name).toBe("a cool drawing.png");
  });

  it("sends a files-only message when there is an image but no text", async () => {
    const { message, replied } = makeFakeMessage();
    const imageBuffer = Buffer.from("only-image");
    await DiscordUtilityService.sendMessageInChunks(
      "reply",
      message,
      null,
      imageBuffer,
      null,
    );
    expect(replied).toHaveLength(1);
    expect(replied[0].content).toBeUndefined();
    expect(replied[0].files).toHaveLength(1);
  });

  it("uses channel.send instead of reply when told to send", async () => {
    const { message, sent, replied } = makeFakeMessage();
    const result = await DiscordUtilityService.sendMessageInChunks(
      "send",
      message,
      "broadcast",
      null,
      null,
    );
    expect(sent).toHaveLength(1);
    expect(replied).toHaveLength(0);
    expect(result.firstMessage).toEqual({ id: "sent-1" });
    expect(result.sentMessages).toEqual([{ id: "sent-1" }]);
  });

  describe("audioRef fetching", () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("fetches an absolute-URL audioRef directly and attaches the audio", async () => {
      const audioBytes = new Uint8Array([1, 2, 3, 4]).buffer;
      const fetchMock = vi.fn(async () => ({
        ok: true,
        headers: {
          get: (name: string) =>
            name === "content-type" ? "application/octet-stream" : null,
        },
        arrayBuffer: async () => audioBytes,
      }));
      vi.stubGlobal("fetch", fetchMock);

      const { message, replied } = makeFakeMessage();
      await DiscordUtilityService.sendMessageInChunks(
        "reply",
        message,
        "here is your song",
        null,
        null,
        "https://storage.example.com/prism/generations/abc.wav",
      );

      // The public URL must be fetched as-is, never routed through the
      // Prism /files endpoint (which mangles absolute URLs into 404s).
      expect(fetchMock).toHaveBeenCalledWith(
        "https://storage.example.com/prism/generations/abc.wav",
        expect.anything(),
      );
      expect(replied).toHaveLength(1);
      expect(replied[0].files).toHaveLength(1);
      expect(replied[0].files![0].name).toMatch(/\.wav$/);
    });

    it("posts the audio URL as a fallback message when the fetch fails", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => ({
          ok: false,
          status: 404,
          headers: { get: () => null },
        })),
      );

      const { message, replied, sent } = makeFakeMessage();
      await DiscordUtilityService.sendMessageInChunks(
        "reply",
        message,
        "here is your song",
        null,
        null,
        "https://storage.example.com/prism/generations/abc.wav",
      );

      expect(replied).toHaveLength(1);
      expect(replied[0].files).toEqual([]);
      expect(sent).toHaveLength(1);
      expect(sent[0].content).toBe(
        "https://storage.example.com/prism/generations/abc.wav",
      );
    });
  });

  it("truncates very long image prompts in the filename and description", async () => {
    const { message, replied } = makeFakeMessage();
    const longPrompt = "p".repeat(2000);
    await DiscordUtilityService.sendMessageInChunks(
      "reply",
      message,
      "here",
      Buffer.from("img"),
      longPrompt,
    );
    const file = replied[0].files![0];
    expect(file.name).toBe("p".repeat(240) + ".png");
    expect(file.description).toBe("p".repeat(1000));
  });
});

describe("replyChunks", () => {
  it("never cuts a reply inside a spoiler", async () => {
    const { replyChunks } = await import("../DiscordUtilityService.ts");
    const chunks = replyChunks(`${"x".repeat(1995)}||Bruce Wayne||`, 2000);
    expect(chunks).toEqual(["x".repeat(1995), "||Bruce Wayne||"]);
  });

  it("never splits a delimiter's two bars across the cut", async () => {
    const { replyChunks } = await import("../DiscordUtilityService.ts");
    const chunks = replyChunks(`${"x".repeat(1999)}||secret||`, 2000);
    expect(chunks).toEqual(["x".repeat(1999), "||secret||"]);
  });

  it("closes and reopens a spoiler longer than a message", async () => {
    const { replyChunks } = await import("../DiscordUtilityService.ts");
    const chunks = replyChunks(`||${"s".repeat(2500)}||`, 2000);
    expect(chunks).toHaveLength(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(2000);
      expect(chunk.startsWith("||") && chunk.endsWith("||")).toBe(true);
    }
  });

  it("reads bars inside code as code, not a spoiler", async () => {
    const { replyChunks } = await import("../DiscordUtilityService.ts");
    const chunks = replyChunks(`\`a || b\` ${"y".repeat(2100)}`, 2000);
    expect(chunks.map((chunk) => chunk.length)).toEqual([2000, 109]);
  });

  it("keeps a code fence that spans a cut as code on both sides", async () => {
    const { replyChunks } = await import("../DiscordUtilityService.ts");
    const code = "```js\na || b\n" + "x".repeat(2010) + "\n```\n";
    const chunks = replyChunks(code.padEnd(3995, "y") + "||secret||", 2000);
    expect(chunks.some((c) => c.includes("||secret||"))).toBe(true);
    expect(chunks.join("")).toBe(code.padEnd(3995, "y") + "||secret||");
  });

  it("never splits an emoji's surrogate pair", async () => {
    const { replyChunks } = await import("../DiscordUtilityService.ts");
    const chunks = replyChunks(`${"x".repeat(1999)}🐺 tail`, 2000);
    expect(chunks[0]).toBe("x".repeat(1999));
    expect(chunks[1].startsWith("🐺")).toBe(true);
  });

  it("cuts at the limit when no spoiler is open there", async () => {
    const { replyChunks } = await import("../DiscordUtilityService.ts");
    const chunks = replyChunks(`||a|| ${"y".repeat(2100)}`, 2000);
    expect(chunks.map((chunk) => chunk.length)).toEqual([2000, 106]);
  });
});
