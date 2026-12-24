import { beforeEach, describe, expect, it, vi } from "vitest";

const close = vi.fn();
let failedRequests: string[] = [];
const waitForSelector = vi.fn();
const screenshot = vi.fn(async () => Buffer.from("png"));

vi.mock("playwright", () => ({
  chromium: {
    launch: async () => ({
      close,
      newPage: async () => {
        let onFailure = (_request: { url: () => string }) => {};
        return {
          setDefaultTimeout: () => {},
          on: (_event: string, listener: typeof onFailure) => {
            onFailure = listener;
          },
          setContent: async () => {
            for (const url of failedRequests) onFailure({ url: () => url });
          },
          waitForSelector,
          screenshot,
        };
      },
    }),
  },
}));

const { renderHtmlToPng, tryRenderHtmlToPng } =
  await import("../commandUtils.ts");

const size = { width: 10, height: 10, drawnSelector: "text" };

beforeEach(() => {
  failedRequests = [];
  close.mockReset();
  screenshot.mockClear();
  waitForSelector.mockReset().mockResolvedValue({});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("renderHtmlToPng", () => {
  it("takes the picture, its background too, once something is drawn", async () => {
    expect(await renderHtmlToPng("<p>", size)).toEqual(Buffer.from("png"));
    expect(screenshot).toHaveBeenCalledWith({ type: "png" });
    expect(waitForSelector.mock.calls[0][0]).toBe("text");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("fails, instead of a blank picture, when d3 did not load", async () => {
    failedRequests = ["https://d3js.org/d3.v7.min.js"];
    await expect(renderHtmlToPng("<p>", size)).rejects.toThrow(/d3js\.org/);
    expect(screenshot).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("fails when nothing was drawn, which a command can take as null", async () => {
    waitForSelector.mockRejectedValue(new Error("Timeout 8000ms exceeded"));
    await expect(renderHtmlToPng("<p>", size)).rejects.toThrow(/Timeout/);
    expect(await tryRenderHtmlToPng("<p>", size)).toBeNull();
    expect(screenshot).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(2);
  });
});
