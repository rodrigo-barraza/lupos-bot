import { beforeEach, describe, expect, it, vi } from "vitest";

const { guardedFetch, upload } = vi.hoisted(() => ({
  guardedFetch: vi.fn(),
  upload: vi.fn(),
}));

vi.mock("#root/wrappers/MinioWrapper.ts", () => ({
  default: {
    isAvailable: () => true,
    getPublicUrl: (key: string) => `https://files.example/${key}`,
    upload,
  },
}));
vi.mock("#root/services/MongoService.ts", () => ({
  default: {
    getDb: () => {
      throw new Error("no database in this test");
    },
  },
}));
vi.mock("#root/services/ScraperService.ts", () => ({ default: {} }));
vi.mock("#root/utilities.ts", () => ({ default: {} }));
vi.mock("#root/utilities/GuardedFetch.ts", async (original) => ({
  ...(await original<typeof import("#root/utilities/GuardedFetch.ts")>()),
  guardedFetch,
}));

const { default: MediaArchivalService } =
  await import("#root/services/MediaArchivalService.ts");
const { guardedFetch: realGuardedFetch } = await vi.importActual<
  typeof import("#root/utilities/GuardedFetch.ts")
>("#root/utilities/GuardedFetch.ts");

const MEGABYTE = 1024 * 1024;

describe("archiving the media of a chat message", () => {
  beforeEach(() => {
    guardedFetch.mockReset();
    upload.mockReset().mockResolvedValue(undefined);
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("stores nothing from a link into the home network, and never calls it", async () => {
    guardedFetch.mockImplementation(realGuardedFetch);
    const plainFetch = vi.spyOn(globalThis, "fetch");
    for (const url of [
      "http://192.168.1.2/secret.png",
      "http://127.0.0.1:5599/x.png",
      "http://[::1]/x.png",
    ]) {
      expect(await MediaArchivalService.archiveFromUrl(url)).toBeNull();
    }
    expect(plainFetch).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    plainFetch.mockRestore();
  });

  it("stops reading a file past the size limit that declared no length", async () => {
    let sent = 0;
    guardedFetch.mockResolvedValue(
      new Response(
        new ReadableStream({
          pull(controller) {
            sent += 1;
            if (sent > 200) return controller.close();
            controller.enqueue(new Uint8Array(MEGABYTE));
          },
        }),
        { headers: { "content-type": "image/png" } },
      ),
    );
    expect(
      await MediaArchivalService.archiveFromUrl("https://example.com/a.png"),
    ).toBeNull();
    expect(sent).toBeLessThan(40);
    expect(upload).not.toHaveBeenCalled();
  });

  it("stores an ordinary public file", async () => {
    guardedFetch.mockResolvedValue(
      new Response(new Uint8Array([1, 2, 3]), {
        headers: { "content-type": "image/png" },
      }),
    );
    const ref = await MediaArchivalService.archiveFromUrl(
      "https://example.com/a.png",
    );
    expect(ref).toMatchObject({ size: 3, contentType: "image/png" });
    expect(upload).toHaveBeenCalledTimes(1);
  });
});
