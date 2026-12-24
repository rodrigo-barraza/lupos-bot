// ============================================================
// HighlightCleanup.test.ts — old cards that show what they may not
// ============================================================

import { describe, expect, it, vi } from "vitest";
import type { Client } from "discord.js";
import {
  PUBLIC_ID,
  STAFF_ID,
  THREAD_ID,
  archive,
  cards,
  channel,
  client,
  edited,
  fetchChannel,
  field,
  highlights,
  knows,
  makeReacted,
  parent,
  people,
  posted,
  replyTo,
  useHighlightScene,
} from "./support/highlightScene.ts";

const { cleanHighlights } = await import("../HighlightCleanup.ts");

useHighlightScene();

const ADULT_ID = "31";
const clean = (apply: boolean) =>
  cleanHighlights(client as unknown as Client, { apply });

const fine = {
  cards: 1,
  faults: {
    messageDeleted: 0,
    messagePrivate: 0,
    quoteDeleted: 0,
    quotePrivate: 0,
  },
  ageRestricted: 0,
  failed: 0,
};
const withFault = (fault: string) => ({
  ...fine,
  faults: { ...fine.faults, [fault]: 1 },
});

/** The message of the test, read back as Discord has it now. */
const message = (id: string, answers = PUBLIC_ID) =>
  makeReacted([{ by: people(5) }], { ...replyTo(answers), id });

describe("cleaning up #highlights", () => {
  it.each([
    ["messageDeleted", "its message was deleted", PUBLIC_ID],
    ["messageDeleted", "its thread was deleted", THREAD_ID],
    ["messagePrivate", "its channel is not public", STAFF_ID],
  ])("finds %s and removes the card: %s", async (fault, _why, channelId) => {
    const holds = [parent("secret", { id: "here" })];
    knows(channel(PUBLIC_ID), channel(STAFF_ID, { isPublic: false, holds }));
    posted({ messageId: "here", channelId });

    expect(await clean(false)).toEqual(withFault(fault));
    expect(highlights.delete).not.toHaveBeenCalled();
    expect(cards.documents).toHaveLength(1);

    expect(await clean(true)).toEqual(withFault(fault));
    expect(highlights.delete.mock.calls).toEqual([["900"]]);
    expect(await clean(true)).toEqual({ ...fine, cards: 0 });
  });

  it.each([
    ["quoteDeleted", PUBLIC_ID],
    ["quotePrivate", STAFF_ID],
  ])("finds %s and draws the card without it", async (fault, answers) => {
    const holds = [parent("secret")];
    knows(
      channel(PUBLIC_ID, { holds: [message("here", answers)] }),
      channel(STAFF_ID, { isPublic: false, holds }),
    );
    const quote = { quotedMessageId: "77", quotedChannelId: answers };
    posted({ messageId: "here", ...quote });

    expect(await clean(false)).toEqual(withFault(fault));
    expect(highlights.edit).not.toHaveBeenCalled();

    expect(await clean(true)).toEqual(withFault(fault));
    expect(highlights.delete).not.toHaveBeenCalled();
    expect(highlights.edit).toHaveBeenCalledTimes(1);
    expect(field(edited()[0], "Replying To")).toBeUndefined();
    expect(await clean(true)).toEqual(fine);
  });

  it("asks the archive what a card quotes when the card does not say", async () => {
    knows(channel(PUBLIC_ID, { holds: [message("here")] }));
    cards.documents.push({ messageId: "here", channelId: PUBLIC_ID });
    archive.documents.push({ id: "here", ...replyTo(PUBLIC_ID) });
    expect(await clean(false)).toEqual(withFault("quoteDeleted"));
  });

  it("leaves a card alone when all it shows is there for everyone", async () => {
    const holds = [message("here"), parent("hello")];
    knows(channel(PUBLIC_ID, { holds }));
    posted({
      messageId: "here",
      quotedMessageId: "77",
      quotedChannelId: PUBLIC_ID,
    });
    expect(await clean(true)).toEqual(fine);
    expect(highlights.edit).not.toHaveBeenCalled();
  });

  it("counts a card from an age-restricted channel, and leaves it", async () => {
    const holds = [message("here")];
    knows(channel(ADULT_ID, { nsfw: true, holds }));
    posted({ messageId: "here", channelId: ADULT_ID });
    expect(await clean(true)).toEqual({ ...fine, ageRestricted: 1 });
    expect(highlights.delete).not.toHaveBeenCalled();
  });

  it("takes no answer for no deletion, and goes on", async () => {
    fetchChannel.mockRejectedValueOnce(new Error("socket hang up"));
    knows(channel(PUBLIC_ID));
    posted({ messageId: "unanswered" });
    posted({ messageId: "gone", highlightMessageId: "901" });
    expect(await clean(true)).toEqual({
      ...withFault("messageDeleted"),
      cards: 2,
      failed: 1,
    });
    expect(highlights.delete.mock.calls).toEqual([["901"]]);
    expect(cards.documents).toMatchObject([{ messageId: "unanswered" }]);
  });

  it("prints nothing about a card", async () => {
    knows(channel(PUBLIC_ID, { holds: [message("here")] }));
    posted({ messageId: "here", quotedMessageId: "77", quotedChannelId: "78" });
    await clean(true);
    expect(highlights.edit).toHaveBeenCalledTimes(1);
    for (const level of ["log", "warn", "error"] as const) {
      expect(vi.mocked(console[level])).not.toHaveBeenCalled();
    }
  });
});
