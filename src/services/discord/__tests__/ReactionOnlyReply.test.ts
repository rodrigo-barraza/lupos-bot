// A reaction can be Lupos's whole answer to someone who addressed him,
// and that answer must be visible: his own reaction, else a 👍 he adds,
// else 👍 said in words. A stray [[pass]] never eats a real answer.

import { describe, expect, it, vi } from "vitest";
import { Collection } from "discord.js";

import {
  confirmReactionOnly,
  FALLBACK_REACTION,
} from "../ReactionOnlyReply.ts";
import { isReactionOnlyReply, withoutPassToken } from "../MessageEnvelope.ts";

function messageWith({
  ownReaction = false,
  fetchFails = false,
  reactFails = false,
} = {}) {
  const reactions = new Collection(
    ownReaction ? [["🐺", { me: true }]] : [["🍩", { me: false }]],
  );
  return {
    id: "1",
    channel: {
      messages: {
        fetch: fetchFails
          ? vi.fn().mockRejectedValue(new Error("Unknown Message"))
          : vi.fn().mockResolvedValue({ reactions: { cache: reactions } }),
      },
    },
    react: reactFails
      ? vi.fn().mockRejectedValue(new Error("Missing Permissions"))
      : vi.fn().mockResolvedValue(undefined),
    reply: vi.fn().mockResolvedValue({ id: "2" }),
  } as never as import("discord.js").Message & {
    react: ReturnType<typeof vi.fn>;
    reply: ReturnType<typeof vi.fn>;
  };
}

describe("a reaction-only answer", () => {
  it("is left alone when his own reaction is on the message", async () => {
    const message = messageWith({ ownReaction: true });
    expect(await confirmReactionOnly(message)).toBe("reacted");
    expect(message.react).not.toHaveBeenCalled();
    expect(message.reply).not.toHaveBeenCalled();
  });

  it("gets his fallback reaction when his own never landed", async () => {
    const message = messageWith();
    expect(await confirmReactionOnly(message)).toBe("fallback-reaction");
    expect(message.react).toHaveBeenCalledWith(FALLBACK_REACTION);
  });

  it("is said in one emoji, without a ping, when he cannot react", async () => {
    const message = messageWith({ fetchFails: true, reactFails: true });
    expect(await confirmReactionOnly(message)).toBe("fallback-text");
    expect(message.reply).toHaveBeenCalledWith({
      content: FALLBACK_REACTION,
      allowedMentions: { repliedUser: false },
    });
  });
});

describe("the pass token on an addressed turn", () => {
  it("means a reaction-only answer only when it is the whole reply", () => {
    expect(isReactionOnlyReply("  [[PASS]]\n")).toBe(true);
    expect(isReactionOnlyReply("lol fine [[pass]]")).toBe(false);
    expect(isReactionOnlyReply("")).toBe(false);
  });

  it("is taken out of a reply that also said something", () => {
    expect(withoutPassToken("lol fine [[pass]]")).toBe("lol fine");
  });
});
