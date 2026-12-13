// His replies ping no one: not their asker, however long they took, not
// whoever the reply lands under, not anyone he names. An ambient quip is
// also silent.

import { describe, expect, it } from "vitest";
import { MessageFlags } from "discord.js";

import { mentionOptions, NO_PING } from "../ReplyDelivery.ts";

describe("a reply's mentions", () => {
  it("never ping anyone, asker, replied-to author or a member he names", () => {
    const options = mentionOptions({ ambient: false });
    expect(options.allowedMentions).toEqual({
      parse: [],
      users: [],
      repliedUser: false,
    });
    expect(options.flags).toBeUndefined();
  });

  it("post an ambient interjection silently", () => {
    const options = mentionOptions({ ambient: true });
    expect(options.allowedMentions.users).toEqual([]);
    expect(options.flags).toBe(MessageFlags.SuppressNotifications);
  });

  it("are none at all on his refusals and fallbacks", () => {
    expect(NO_PING.allowedMentions).toEqual({ parse: [], repliedUser: false });
  });
});
