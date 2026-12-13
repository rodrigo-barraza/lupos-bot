// An answer pings its asker only when it took long enough that they may
// have looked away; everyone else he tags is pinged; an ambient quip is
// silent and pings no one it wasn't meant for.

import { describe, expect, it } from "vitest";
import { MessageFlags } from "discord.js";

import {
  deliveryFor,
  mentionOptions,
  PING_ASKER_AFTER_MS,
} from "../ReplyDelivery.ts";

const ASKER = "166745313258897409";
const OTHER = "355955981202489344";
const ASKED_AT = Date.parse("2026-12-12T20:00:00Z");

describe("a reply's delivery", () => {
  it("does not ping an asker who is still in the conversation", () => {
    const delivery = deliveryFor({
      askerId: ASKER,
      askedAt: ASKED_AT,
      ambient: false,
      now: ASKED_AT + 8_000,
    });
    const options = mentionOptions(
      `<@${ASKER}> lol no. ask <@${OTHER}>`,
      delivery,
    );
    expect(options.allowedMentions.repliedUser).toBe(false);
    expect(options.allowedMentions.users).toEqual([OTHER]);
    expect(options.flags).toBeUndefined();
  });

  it("pings the asker when the answer took long", () => {
    const delivery = deliveryFor({
      askerId: ASKER,
      askedAt: ASKED_AT,
      ambient: false,
      now: ASKED_AT + PING_ASKER_AFTER_MS + 1,
    });
    const options = mentionOptions(
      `<@!${ASKER}> here's your drawing`,
      delivery,
    );
    expect(options.allowedMentions.repliedUser).toBe(true);
    expect(options.allowedMentions.users).toEqual([ASKER]);
  });

  it("posts an ambient interjection as a silent message", () => {
    const delivery = deliveryFor({
      askerId: ASKER,
      askedAt: ASKED_AT,
      ambient: true,
      now: ASKED_AT + PING_ASKER_AFTER_MS * 5,
    });
    const options = mentionOptions("chat is cooked", delivery);
    expect(options.flags).toBe(MessageFlags.SuppressNotifications);
    expect(options.allowedMentions.repliedUser).toBe(false);
    expect(options.allowedMentions.parse).toEqual(["roles", "everyone"]);
  });
});
