// His replies never ping their asker, however long they took, nor whoever
// the reply lands under; members he tags on purpose still are; an ambient
// quip pings nobody and is silent.

import { describe, expect, it } from "vitest";
import { MessageFlags } from "discord.js";

import { asksToPing, mentionOptions, NO_PING } from "../ReplyDelivery.ts";

const ASKER = "166745313258897409";
const OTHER = "355955981202489344";

describe("a reply's mentions", () => {
  it("never ping the asker or the replied-to author", () => {
    const options = mentionOptions(
      `<@${ASKER}> lol no. ask <@!${OTHER}> <@&123> @everyone`,
      { askerId: ASKER, ambient: false },
    );
    expect(options.allowedMentions).toEqual({
      parse: [],
      users: [],
      repliedUser: false,
    });
    expect(options.flags).toBeUndefined();
  });

  it("ping the people he names only when the asker asked him to", () => {
    expect(
      asksToPing("rank chatters and @ them based on their throat game"),
    ).toBe(true);
    expect(asksToPing("ping kvz in an hour")).toBe(true);
    expect(asksToPing("who is the worst chatter")).toBe(false);
    const options = mentionOptions(`1. <@${OTHER}> 2. <@${ASKER}>`, {
      askerId: ASKER,
      ambient: false,
      pingTagged: true,
    });
    expect(options.allowedMentions.users).toEqual([OTHER]);
  });

  it("ping nobody in an ambient interjection, posted silently", () => {
    const options = mentionOptions(`chat is cooked <@${OTHER}>`, {
      askerId: ASKER,
      ambient: true,
    });
    expect(options.allowedMentions.users).toEqual([]);
    expect(options.allowedMentions.repliedUser).toBe(false);
    expect(options.flags).toBe(MessageFlags.SuppressNotifications);
  });

  it("are none at all on his refusals and fallbacks", () => {
    expect(NO_PING.allowedMentions).toEqual({ parse: [], repliedUser: false });
  });
});
