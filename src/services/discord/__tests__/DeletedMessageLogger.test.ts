// Deleting a right-clicked message cancels the asks on it, even when the
// message arrives partial and can no longer be fetched.

import { describe, expect, it, vi } from "vitest";

vi.mock("#root/config.ts", () => ({ default: {} }));
vi.mock("#root/services/DiscordUtilityService.ts", () => ({ default: {} }));
vi.mock("#root/services/discord/ContextAsk.ts", () => ({
  askIdsOnTarget: (id: string) => (id === "target-1" ? ["ask-1"] : []),
  deliveryTargetOf: (m: { target?: { id: string } }) => m.target ?? m,
}));

const withdrawMessages = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("#root/services/looks/LookUpkeep.ts", () => ({ withdrawMessages }));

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

  it("takes an ask out of the queue by its target, however long it waited", () => {
    DiscordState.queuedData.push({
      message: {
        id: "old-ask",
        target: { id: "target-2" },
        channel: { id: "c" },
      },
    } as never);
    const interval = setInterval(() => {}, 1e6);
    DiscordState.typingIntervals["c"] = interval;
    DeletedMessageLogger.forgetDeletedMessage("c", "target-2");
    expect(DiscordState.queuedData).toHaveLength(0);
    expect(DiscordState.isMessageCancelled("old-ask")).toBe(true);
    expect(DiscordState.typingIntervals["c"]).toBeUndefined();
    clearInterval(interval);
  });
});

describe("what came from a deleted message", () => {
  it("is taken out of the looks, one message or many", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { handleMessageDelete, handleMessageBulkDelete } =
      DeletedMessageLogger;
    const from = [{} as never, {} as never] as const;
    const message = { id: "1", channelId: "c", guildId: null };
    await handleMessageDelete(...from, message as never);
    expect(withdrawMessages).toHaveBeenLastCalledWith(["1"]);
    await handleMessageBulkDelete(
      ...from,
      new Map([
        ["2", message],
        ["3", message],
      ]) as never,
      { id: "c", guildId: null } as never,
    );
    expect(withdrawMessages).toHaveBeenLastCalledWith(["2", "3"]);
  });
});
