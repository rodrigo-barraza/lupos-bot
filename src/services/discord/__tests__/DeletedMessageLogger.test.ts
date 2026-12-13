// Deleting a right-clicked message cancels the asks on it, even when the
// message arrives partial and can no longer be fetched.

import { describe, expect, it, vi } from "vitest";

vi.mock("#root/config.ts", () => ({ default: {} }));
vi.mock("#root/services/DiscordUtilityService.ts", () => ({ default: {} }));
vi.mock("#root/services/discord/ContextAsk.ts", () => ({
  askIdsOnTarget: (id: string) => (id === "target-1" ? ["ask-1"] : []),
}));

const DiscordState = (await import("../DiscordState.ts")).default;
const { default: DeletedMessageLogger } =
  await import("../DeletedMessageLogger.ts");

describe("deleting a right-clicked message", () => {
  it("cancels its asks before anything can fail", async () => {
    const markCancelled = vi.spyOn(DiscordState, "markCancelled");
    vi.spyOn(console, "error").mockImplementation(() => {});
    await DeletedMessageLogger.handleMessageDelete(
      {} as never,
      {} as never,
      {
        id: "target-1",
        partial: true,
        fetch: vi.fn().mockRejectedValue(new Error("Unknown Message")),
      } as never,
    );
    expect(markCancelled).toHaveBeenCalledWith("ask-1");
  });
});
