import { isIP } from "node:net";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import DiscordState from "../discord/DiscordState.ts";
import { isTargetGone } from "../discord/ReplySender.ts";
import DiscordUtilityService from "../DiscordUtilityService.ts";
import type { Message } from "discord.js";

/** Where each host name leads; any other is not found. */
const HOSTS: Record<string, string> = vi.hoisted(() => ({
  "storage.example.com": "93.184.215.14",
  "files.home.arpa": "2606:4700::6810:84e5",
  "storage.example.net": "10.0.0.7",
}));
vi.mock("node:dns", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  lookup: (
    host: string,
    _options: unknown,
    done: (error: Error | null, addresses?: object[]) => void,
  ) =>
    HOSTS[host]
      ? done(null, [{ address: HOSTS[host], family: isIP(HOSTS[host]) }])
      : done(new Error(`ENOTFOUND ${host}`)),
}));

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
    id: "asked",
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

/** A stored file as file stores answer it: no name, no useful type. */
const file = (bytes: number[], contentType = "application/octet-stream") =>
  new Response(new Uint8Array(bytes), {
    headers: { "content-type": contentType },
  });

const MEGABYTE = 1024 * 1024;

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
      const fetchMock = vi.fn(async () => file([1, 2, 3, 4]));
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
        vi.fn(async () => new Response(null, { status: 404 })),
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
    const answer = (status: number) =>
      new Response(new Uint8Array([1, 2]), { status });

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
      ["in the store", "minio://prism/generations/abc.png"],
      ["at a private address", "http://192.168.1.20:9000/prism/abc.png"],
      ["at a bare host name", "http://minio:9000/prism/abc.png"],
      [
        "at a home network's name for a public address",
        "https://files.home.arpa/prism/abc.png",
      ],
      [
        "at a public name for a private address",
        "https://storage.example.net/prism/abc.png",
      ],
      [
        "longer than a message",
        `https://storage.example.com/${"a".repeat(2000)}.png`,
      ],
    ])(
      "says so instead of posting a link nobody can open, %s",
      async (_, url) => {
        const { sent } = await postPicture(url, () => {
          throw new Error("fetch failed");
        });
        expect(sent.map(({ content }) => content)).toEqual([
          "I made the picture, but I couldn't post it here.",
        ]);
      },
    );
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

  describe("files that cannot be attached", () => {
    const NOTE = "I made the picture, but I couldn't post it here.";
    const refusal = (code: number, message = "refused") =>
      Object.assign(new Error(message), { code, status: 400 });

    beforeEach(() => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      DiscordState.cancelledMessageIds.clear();
    });

    /** Post `text` with a picture, Discord refusing any files with `error`. */
    async function postRefused(
      text: string | null,
      error: Error,
      onRefusal = () => {},
    ) {
      const fake = makeFakeMessage();
      const accept = vi.mocked(fake.message.reply).getMockImplementation()!;
      vi.mocked(fake.message.reply).mockImplementation(async (payload) => {
        if ((payload as unknown as SentPayload).files?.length) {
          onRefusal();
          throw error;
        }
        return accept(payload);
      });
      const posting = DiscordUtilityService.sendMessageInChunks(
        "reply",
        fake.message,
        text,
        Buffer.from("png"),
        "a cool drawing",
      );
      return { ...fake, posting };
    }
    const contents = (posts: SentPayload[]) =>
      posts.map(({ content }) => content);

    it("posts the words once and says what is missing when Discord refuses the upload", async () => {
      const text = "a".repeat(2000) + "b".repeat(10);
      const { replied, sent, posting } = await postRefused(
        text,
        refusal(50013),
      );
      await posting;
      expect(contents(replied)).toEqual(["a".repeat(2000), "b".repeat(10)]);
      expect(contents(sent)).toEqual([NOTE]);
    });

    it("answers with the note alone when a refused picture had no words", async () => {
      const { replied, sent, posting } = await postRefused(
        null,
        refusal(40005),
      );
      await posting;
      expect(contents(replied)).toEqual([NOTE]);
      expect(sent).toEqual([]);
    });

    it.each([
      ["with words", "here you go"],
      ["without words", null],
    ])(
      "says nothing is missing when the upload had arrived after all, %s",
      async (_case, text) => {
        const { message, sent } = makeFakeMessage();
        const byNonce = new Map<unknown, object>();
        const reply = vi.mocked(message.reply);
        reply.mockImplementation(async (payload) => {
          const { nonce, files } = payload as {
            nonce?: string;
            files: object[];
          };
          const known = byNonce.get(nonce);
          if (known) return known as never;
          byNonce.set(nonce, {
            id: "arrived",
            attachments: new Map(files.entries()),
          });
          throw new Error("other side closed");
        });
        const posted = await DiscordUtilityService.sendMessageInChunks(
          "reply",
          message,
          text,
          Buffer.from("png"),
          "a cool drawing",
        );
        expect(posted.sentMessages.map(({ id }) => id)).toEqual(["arrived"]);
        expect(reply).toHaveBeenCalledTimes(2);
        expect(sent).toEqual([]);
      },
    );

    it.each([
      ["the message is unknown", refusal(10008)],
      ["the channel is unknown", refusal(10003)],
      ["he lost access", refusal(50001)],
      [
        "it was a reply to a deleted message",
        refusal(
          50035,
          "Invalid Form Body\nmessage_reference[MESSAGE_REFERENCE_UNKNOWN_MESSAGE]: Unknown message",
        ),
      ],
    ])("posts nothing more when %s", async (_why, error) => {
      const { replied, sent, posting } = await postRefused("words", error);
      await expect(posting).rejects.toSatisfy(isTargetGone);
      expect([...replied, ...sent]).toEqual([]);
    });

    it("posts nothing more once the asker deleted their message during the upload", async () => {
      const { replied, sent, posting } = await postRefused(
        "words",
        refusal(40005),
        () => DiscordState.cancelledMessageIds.add("asked"),
      );
      await expect(posting).rejects.toSatisfy(isTargetGone);
      expect([...replied, ...sent]).toEqual([]);
    });

    it("does not try to upload a picture over the channel's limit", async () => {
      const { message, replied, sent } = makeFakeMessage();
      await DiscordUtilityService.sendMessageInChunks(
        "reply",
        message,
        "here you go",
        Buffer.alloc(10 * MEGABYTE + 1),
        null,
      );
      expect(replied).toMatchObject([{ content: "here you go", files: [] }]);
      expect(contents(sent)).toEqual([NOTE]);
    });

    it("stops reading a file of undeclared size at the channel's limit", async () => {
      let read = 0;
      const endless = new ReadableStream<Uint8Array>({
        pull(controller) {
          read += MEGABYTE;
          if (read > 40 * MEGABYTE) controller.close();
          else controller.enqueue(new Uint8Array(MEGABYTE));
        },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(endless)),
      );
      const { message, sent } = makeFakeMessage();
      await DiscordUtilityService.sendMessageInChunks(
        "reply",
        message,
        "here you go",
        null,
        null,
        null,
        "minio://prism/generations/abc.mp4",
      );
      expect(contents(sent)).toEqual([
        "I made the clip, but I couldn't post it here.",
      ]);
      expect(read).toBeLessThan(15 * MEGABYTE);
    });

    it.each([
      ["with words", "here you go"],
      ["without words", null],
    ])(
      "keeps long links whole and under Discord's limit, %s",
      async (_case, text) => {
        vi.stubGlobal(
          "fetch",
          vi.fn(async () => new Response(null, { status: 404 })),
        );
        const link = (name: string) =>
          `https://storage.example.com/${name}?signature=${"s".repeat(1200)}`;
        const { message, replied, sent } = makeFakeMessage();
        await DiscordUtilityService.sendMessageInChunks(
          "reply",
          message,
          text,
          null,
          null,
          link("song.mp3"),
          link("clip.mp4"),
        );
        const posts = contents([...replied, ...sent]);
        expect(posts.every((content) => content!.length <= 2000)).toBe(true);
        expect(posts.map((content) => content!.trim())).toEqual([
          ...(text ? [text] : []),
          link("song.mp3"),
          link("clip.mp4"),
        ]);
      },
    );
  });

  it("names a file by its link when the store does not say what it is", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => file([1, 2, 3])),
    );
    const namesFor = async (videoUrl: string, imageUrl: string) => {
      const { message, replied } = makeFakeMessage();
      await DiscordUtilityService.sendMessageInChunks(
        "reply",
        message,
        "here you go",
        null,
        null,
        null,
        videoUrl,
        imageUrl,
      );
      return replied[0].files!.map(({ name }) => name);
    };
    expect(
      await namesFor(
        "https://storage.example.com/a/clip.webm?X-Signature=a.b/c.mp4",
        "minio://prism/generations/party.gif",
      ),
    ).toEqual(["clip.webm", "image.gif"]);
    expect(
      await namesFor(
        "https://storage.example.com/download.php",
        "minio://prism/generations/abc",
      ),
    ).toEqual(["clip.mp4", "image.png"]);
    vi.unstubAllGlobals();
  });
});
