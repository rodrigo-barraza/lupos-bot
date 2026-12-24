// AIService.captionImages shares one caption per (type, url) between
// callers — the trigger's captions are prefetched at acceptance and the
// extraction / reference-image steps join them — without changing what a
// caller gets back, and without keeping a failure.

// The address guard has its own test; here its requests land on the stub.
vi.mock("#root/utilities/GuardedFetch.ts", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("#root/utilities/GuardedFetch.ts")
  >()),
  guardedFetch: (url: string, init: RequestInit) => fetch(url, init),
}));

vi.mock("../PrismService", () => ({
  default: { captionImage: vi.fn(), transcribeAudio: vi.fn() },
}));
vi.mock("../DiscordUtilityService", () => ({ default: {} }));

const AIService = (await import("../AIService.ts")).default;
const PrismService = (await import("../PrismService.ts")).default;
const CurrentService = (await import("../CurrentService.ts")).default;
const { clearNetMemos } = await import("#root/utilities/net.ts");
const { RefusedUrlError } = await import("#root/utilities/GuardedFetch.ts");
const { traceIdOf } = await import("#root/utilities/traceIds.ts");

const IMAGE_URL = "https://cdn.discordapp.com/attachments/1/2/cat.png";

/** One fake Mongo collection per caption type (ImageCaptions, EmojiCaptions, …). */
function fakeMongo() {
  const collections = new Map<string, ReturnType<typeof fakeCollection>>();
  function fakeCollection() {
    const stored = new Map<string, Record<string, unknown>>();
    return {
      findOne: vi.fn(
        async ({ hash }: { hash: string }) => stored.get(hash) ?? null,
      ),
      insertOne: vi.fn(async (doc: Record<string, unknown>) => {
        stored.set(doc.hash as string, doc);
      }),
    };
  }
  const collectionNamed = (name: string) => {
    if (!collections.has(name)) collections.set(name, fakeCollection());
    return collections.get(name)!;
  };
  return {
    collection: collectionNamed("EmojiCaptions"),
    client: { db: () => ({ collection: collectionNamed }) } as never,
  };
}

let downloads = 0;

beforeEach(() => {
  clearNetMemos();
  downloads = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      downloads++;
      return new Response(`bytes of ${url}`, {
        headers: { "content-type": "image/png" },
      });
    }),
  );
  vi.mocked(PrismService.captionImage).mockReset();
  vi.mocked(PrismService.captionImage).mockResolvedValue({
    text: "a cat",
    model: "m",
    provider: "p",
  } as never);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("AIService.captionImages — shared captions", () => {
  it("two callers captioning one image at once share one download and one vision call", async () => {
    const { client, collection } = fakeMongo();
    // Each test uses its own URL: the caption memo is module-wide.
    const url = `${IMAGE_URL}?case=shared`;
    const [prefetched, joined] = await Promise.all([
      AIService.captionImages([url], client, "EMOJI"),
      AIService.captionImages([url], client, "EMOJI"),
    ]);
    expect(prefetched.images).toEqual(["a cat"]);
    expect(joined.images).toEqual(["a cat"]);
    expect([...joined.imagesMap.values()][0]).toMatchObject({
      url,
      caption: "a cat",
    });
    expect(PrismService.captionImage).toHaveBeenCalledOnce();
    expect(collection.insertOne).toHaveBeenCalledOnce();
    expect(downloads).toBe(1);
  });

  it("keeps caption types apart (IMAGE and EMOJI are different prompts)", async () => {
    const { client } = fakeMongo();
    const url = `${IMAGE_URL}?case=types`;
    await AIService.captionImages([url], client, "IMAGE");
    await AIService.captionImages([url], client, "EMOJI");
    expect(PrismService.captionImage).toHaveBeenCalledTimes(2);
    const prompts = vi
      .mocked(PrismService.captionImage)
      .mock.calls.map((call) => call[0].prompt);
    expect(prompts[0]).toContain("Describe this image.");
    expect(prompts[1]).toContain("Describe this emoji.");
    expect(downloads).toBe(1); // the hash of immutable media is shared
  });

  it("keeps no failed caption: the next caller tries again", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { client } = fakeMongo();
    const url = `${IMAGE_URL}?case=retry`;
    vi.mocked(PrismService.captionImage).mockRejectedValueOnce(
      new Error("vision down"),
    );
    expect(
      (await AIService.captionImages([url], client, "IMAGE")).images,
    ).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("vision down"));
    expect(
      (await AIService.captionImages([url], client, "IMAGE")).images,
    ).toEqual(["a cat"]);
  });

  it("does not hold up an answer for the words of a picture that is shown as well", async () => {
    vi.useFakeTimers();
    const { client } = fakeMongo();
    const url = `${IMAGE_URL}?case=shown`;
    let describe = (_result: unknown) => {};
    vi.mocked(PrismService.captionImage).mockReturnValueOnce(
      new Promise((resolve) => {
        describe = resolve;
      }) as never,
    );
    const shown = AIService.captionImages([url], client, "IMAGE", {
      shown: true,
    });
    const unseen = AIService.captionImages([url], client, "IMAGE");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await shown).toMatchObject({ images: [], failed: new Map() });
    // Written all the same, for whoever has only the words.
    describe({ text: "a cat", model: "m", provider: "p" });
    expect((await unseen).images).toEqual(["a cat"]);
    expect(PrismService.captionImage).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  it("does not wait without end for words that are all he gets", async () => {
    vi.useFakeTimers();
    const { client } = fakeMongo();
    vi.mocked(PrismService.captionImage).mockReturnValueOnce(
      new Promise(() => {}) as never,
    );
    const hung = AIService.captionImages(
      [`${IMAGE_URL}?case=vision-hung`],
      client,
      "IMAGE",
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await hung).images).toEqual([]);
    vi.useRealTimers();
  });

  it("a caption cache that fails or hangs leaves the picture without a caption", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { client, collection } = fakeMongo();
    collection.findOne.mockRejectedValueOnce(new Error("mongo down"));
    const failed = await AIService.captionImages(
      [`${IMAGE_URL}?case=mongo-down`],
      client,
      "EMOJI",
    );
    expect(failed).toMatchObject({ images: [], failed: new Map() });

    collection.findOne.mockReturnValueOnce(new Promise<null>(() => {}));
    const hung = AIService.captionImages(
      [`${IMAGE_URL}?case=mongo-hung`],
      client,
      "EMOJI",
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await hung).images).toEqual([]);
    expect(PrismService.captionImage).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("a caption that could not be stored is still used", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { client, collection } = fakeMongo();
    collection.insertOne.mockRejectedValueOnce(new Error("mongo down"));
    const { images } = await AIService.captionImages(
      [`${IMAGE_URL}?case=insert`],
      client,
      "EMOJI",
    );
    expect(images).toEqual(["a cat"]);
  });

  it("books a caption under the member it was asked for, not the running turn's", async () => {
    const { client } = fakeMongo();
    const turnOf = (username: string) => ({ author: { username } }) as never;
    CurrentService.setMessage(turnOf("alice"));
    CurrentService.setTraceId("alice-trace");
    const bob = turnOf("bob");
    await AIService.captionImages(
      [`${IMAGE_URL}?case=bob-1`, `${IMAGE_URL}?case=bob-2`],
      client,
      "IMAGE",
      { askedBy: bob },
    );
    await AIService.captionImages([`${IMAGE_URL}?case=al`], client, "IMAGE");
    CurrentService.setMessage(null);
    CurrentService.clearTraceId();
    const [first, second, own] = vi
      .mocked(PrismService.captionImage)
      .mock.calls.map(([{ username, traceId }]) => ({ username, traceId }));
    expect(first).toEqual({ username: "bob", traceId: traceIdOf(bob) });
    expect(second).toEqual(first);
    expect(own).toEqual({ username: "alice", traceId: "alice-trace" });
  });

  /** Hold every download until the returned function lets it through. */
  function holdDownloads(): () => void {
    const open = vi.mocked(fetch).getMockImplementation()!;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    vi.mocked(fetch).mockImplementation(async (...request) => {
      await held;
      return open(...request);
    });
    return release;
  }

  it("books slow work under whoever's turn began it", async () => {
    const { client } = fakeMongo();
    vi.mocked(PrismService.transcribeAudio).mockResolvedValue({
      text: "hello",
    } as never);
    const startTurn = (username: string) => {
      CurrentService.setMessage({ author: { username } });
      CurrentService.setTraceId(`${username}-trace`);
    };
    const release = holdDownloads();
    startTurn("alice");
    const work = [
      AIService.captionImages([`${IMAGE_URL}?case=slow`], client, "IMAGE"),
      AIService.transcribeAudioUrls(
        ["https://example.org/voice.ogg"],
        "1",
        client,
      ),
    ];
    startTurn("bob");
    release();
    await Promise.all(work);
    CurrentService.setMessage(null);
    CurrentService.clearTraceId();
    const alices = { username: "alice", traceId: "alice-trace" };
    expect(vi.mocked(PrismService.captionImage).mock.calls).toMatchObject([
      [alices],
    ]);
    expect(vi.mocked(PrismService.transcribeAudio).mock.calls).toMatchObject([
      [alices],
    ]);
  });

  it("lets go of a recording it was refused", async () => {
    const cancelled = vi.fn();
    vi.mocked(fetch).mockResolvedValue(
      new Response(new ReadableStream({ cancel: cancelled }), { status: 403 }),
    );
    await expect(
      AIService.transcribeSpeech("https://example.org/voice.ogg", "1", 1),
    ).rejects.toThrow("HTTP 403");
    expect(cancelled).toHaveBeenCalledOnce();
  });

  it("returns captions in URL order, naming the files it could not open", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { client } = fakeMongo();
    const good = `${IMAGE_URL}?case=order-a`;
    const bad = "https://cdn.discordapp.com/attachments/1/2/missing.png";
    const internal = "http://192.168.1.20/camera.png";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === internal) throw new RefusedUrlError("internal");
        return url === bad
          ? new Response("", { status: 404 })
          : new Response(`bytes of ${url}`, {
              headers: { "content-type": "image/png" },
            });
      }),
    );
    const { images, imagesMap, failed } = await AIService.captionImages(
      [bad, good, internal],
      client,
      "EMOJI",
    );
    expect(failed).toEqual(
      new Map([
        [bad, "unreadable"],
        [internal, "refused"],
      ]),
    );
    expect(images).toEqual(["a cat"]);
    expect([...imagesMap.values()].map((entry) => entry.url)).toEqual([good]);
  });
});
