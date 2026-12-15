import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import DiscordState, { EDIT_MENTION_WINDOW_MS } from "../DiscordState.ts";
import type { Message } from "discord.js";

/**
 * Regression tests for the shared queue/cancellation state.
 * DiscordService and DeletedMessageLogger must both operate on THIS
 * singleton — a previous split-brain bug had each side using its own
 * copy, so deleting a message never cancelled its in-flight reply.
 */

describe("DiscordState", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    DiscordState.queuedData.length = 0;
    DiscordState.cancelledMessageIds.clear();
    DiscordState.acceptedReplyIds.clear();
    DiscordState.isProcessingQueue = false;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("cancellation", () => {
    it("marks a message cancelled and reports it", () => {
      expect(DiscordState.isMessageCancelled("123")).toBe(false);
      DiscordState.markCancelled("123");
      expect(DiscordState.isMessageCancelled("123")).toBe(true);
    });

    it("auto-expires cancellations after an hour, past any queue wait", () => {
      DiscordState.markCancelled("123");
      vi.advanceTimersByTime(60 * 60 * 1000 - 1);
      expect(DiscordState.isMessageCancelled("123")).toBe(true);
      vi.advanceTimersByTime(2);
      expect(DiscordState.isMessageCancelled("123")).toBe(false);
    });

    it("supports manual acknowledgement via cancelledMessageIds.delete", () => {
      DiscordState.markCancelled("123");
      DiscordState.cancelledMessageIds.delete("123");
      expect(DiscordState.isMessageCancelled("123")).toBe(false);
    });
  });

  // A long agent turn watches its trigger so a deletion mid-turn can
  // abandon (and stop) the turn instead of finishing it for nobody.
  describe("watchCancellation", () => {
    it("aborts once the message is cancelled", () => {
      const watch = DiscordState.watchCancellation("m1", 1000);
      vi.advanceTimersByTime(3000);
      expect(watch.signal.aborted).toBe(false);
      DiscordState.markCancelled("m1");
      vi.advanceTimersByTime(1000);
      expect(watch.signal.aborted).toBe(true);
      expect((watch.signal.reason as Error).message).toMatch(/m1 was deleted/);
      watch.dispose();
    });

    it("stops watching after dispose", () => {
      const watch = DiscordState.watchCancellation("m2", 1000);
      watch.dispose();
      DiscordState.markCancelled("m2");
      vi.advanceTimersByTime(5000);
      expect(watch.signal.aborted).toBe(false);
    });

    it("ignores other messages' cancellations", () => {
      const watch = DiscordState.watchCancellation("m3", 1000);
      DiscordState.markCancelled("other");
      vi.advanceTimersByTime(5000);
      expect(watch.signal.aborted).toBe(false);
      watch.dispose();
    });
  });

  describe("queue", () => {
    it("removes a deleted message from the pending queue by id", () => {
      const makeEntry = (id: string) => ({
        message: { id } as Message,
        recentMessages: new Map() as never,
        actionType: "CREATE",
      });
      DiscordState.queuedData.push(
        makeEntry("a"),
        makeEntry("b"),
        makeEntry("c"),
      );

      // Mirror of DeletedMessageLogger's queue-purge loop
      const deletedMessageId = "b";
      for (let i = DiscordState.queuedData.length - 1; i >= 0; i--) {
        if (DiscordState.queuedData[i].message?.id === deletedMessageId) {
          DiscordState.queuedData.splice(i, 1);
        }
      }

      expect(DiscordState.queuedData.map((q) => q.message.id)).toEqual([
        "a",
        "c",
      ]);
    });
  });

  // An edit to a message already taken for a reply must not queue a
  // second one — the edit path checks this before its mention diff,
  // which misreads a partial (uncached) oldMessage as "no mention".
  describe("accepted-for-reply record", () => {
    it("reports a message only after it was accepted", () => {
      expect(DiscordState.wasAcceptedForReply("m1")).toBe(false);
      DiscordState.markAcceptedForReply("m1");
      expect(DiscordState.wasAcceptedForReply("m1")).toBe(true);
      expect(DiscordState.wasAcceptedForReply("m2")).toBe(false);
    });

    it("still holds the record long after a slow reply was posted", () => {
      DiscordState.markAcceptedForReply("m1");
      vi.advanceTimersByTime(10 * 60 * 1000);
      expect(DiscordState.wasAcceptedForReply("m1")).toBe(true);
    });

    it("forgets the record after six hours", () => {
      DiscordState.markAcceptedForReply("m1");
      vi.advanceTimersByTime(6 * 60 * 60 * 1000 + 1);
      expect(DiscordState.wasAcceptedForReply("m1")).toBe(false);
    });
  });

  describe("isEditANewMention", () => {
    const now = 1_790_000_000_000;
    const justEdited = now - 3_000;

    it("treats an edit that adds the mention as a new trigger", () => {
      expect(
        DiscordState.isEditANewMention("m1", true, false, justEdited, now),
      ).toBe(true);
    });

    it("ignores edits that keep, drop or never had the mention", () => {
      expect(
        DiscordState.isEditANewMention("m1", true, true, justEdited, now),
      ).toBe(false);
      expect(
        DiscordState.isEditANewMention("m1", false, true, justEdited, now),
      ).toBe(false);
      expect(
        DiscordState.isEditANewMention("m1", false, false, justEdited, now),
      ).toBe(false);
    });

    // The production double reply: the trigger was evicted from the
    // message cache by the 500-message history fetch, so the typo-fix
    // edit arrived with a partial oldMessage whose mentions read empty.
    it("never re-triggers a message already taken for a reply", () => {
      DiscordState.markAcceptedForReply("m1");
      expect(
        DiscordState.isEditANewMention("m1", true, false, justEdited, now),
      ).toBe(false);
    });

    // 2026-09-25: Discord refreshed the embeds of two uncached messages
    // from September 2025 that mention Lupos — updates with no edit — and
    // both were answered as if just sent.
    it("an update nobody typed (no edited timestamp) is not an edit", () => {
      expect(DiscordState.isEditANewMention("m2", true, false, null, now)).toBe(
        false,
      );
    });

    it("an update of a message last edited long ago is not a new mention", () => {
      expect(
        DiscordState.isEditANewMention(
          "m3",
          true,
          false,
          now - EDIT_MENTION_WINDOW_MS - 1,
          now,
        ),
      ).toBe(false);
      expect(
        DiscordState.isEditANewMention(
          "m3",
          true,
          false,
          now - EDIT_MENTION_WINDOW_MS,
          now,
        ),
      ).toBe(true);
    });
  });
});
