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

    /** What a reply with this picture posts when every fetch goes `fetched`. */
    async function postPicture(imageUrl: string, fetched: () => unknown) {
      vi.useFakeTimers();
      vi.spyOn(console, "error").mockImplementation(() => {});
      const fetchMock = vi.fn(async () => fetched());
      vi.stubGlobal("fetch", fetchMock);
      const { message, replied, sent } = makeFakeMessage();
      try {
        const posting = DiscordUtilityService.sendMessageInChunks(
          "reply",
          message,
          "here you go",
          null,
          null,
          null,
          null,
          imageUrl,
        );
        await vi.runAllTimersAsync();
        await posting;
      } finally {
        vi.useRealTimers();
      }
      return { fetchMock, replied, sent };
    }
    const answer = (status: number) => ({
      ok: status === 200,
      status,
      headers: { get: () => null },
      arrayBuffer: async () => new Uint8Array([1, 2]).buffer,
    });

    it("asks once more after a passing fault, and attaches the picture", async () => {
      const answers = [answer(503), answer(200)];
      const { replied, sent } = await postPicture(
        "minio://prism/generations/abc.png",
        () => answers.shift(),
      );
      expect(replied[0].files).toHaveLength(1);
      expect(sent).toEqual([]);
    });

    it("does not ask again for a picture that is not there", async () => {
      const { fetchMock } = await postPicture(
        "https://storage.example.com/abc.png",
        () => answer(404),
      );
      expect(fetchMock).toHaveBeenCalledOnce();
    });

    it.each([
      "minio://prism/generations/abc.png",
      "http://192.168.1.20:9000/prism/abc.png",
      "http://minio:9000/prism/abc.png",
    ])("says so instead of posting the internal address %s", async (url) => {
      const { sent } = await postPicture(url, () => {
        throw new Error("fetch failed");
      });
      expect(sent.map(({ content }) => content)).toEqual([
        "I made the picture, but I couldn't post it here.",
      ]);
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
