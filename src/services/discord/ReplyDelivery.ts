// ============================================================
// ReplyDelivery — whose phone buzzes when Lupos answers
// ============================================================
// A person in a live conversation doesn't ping whoever they answer: they
// are right there, reading. Discord pings the asker twice over, once for
// the reply itself and once for the <@id> tag his persona writes, and a
// buzz for every quip is how members came to block him. So an answer
// pings its asker only when it took long enough that they may have looked
// away. Anyone else he tags still gets pinged, as he meant; an unaddressed
// (ambient) interjection is a silent message and pings nobody.
// ============================================================

import { MessageFlags } from "discord.js";

/** How long an answer may take before the asker is pinged after all. */
export const PING_ASKER_AFTER_MS = 60_000;

export interface ReplyDelivery {
  /** The member he is answering. */
  askerId: string;
  /** Ping the asker (the answer took long enough that they may be gone). */
  pingAsker: boolean;
  /** Post as a silent message (no push or desktop notification). */
  silent: boolean;
}

/** How a reply to `askerId` is delivered, from how it came and how long it took. */
export function deliveryFor({
  askerId,
  askedAt,
  ambient,
  now = Date.now(),
}: {
  askerId: string;
  askedAt: number;
  ambient: boolean;
  now?: number;
}): ReplyDelivery {
  return {
    askerId,
    pingAsker: !ambient && now - askedAt > PING_ASKER_AFTER_MS,
    silent: ambient,
  };
}

/** The users a message's text tags (<@id> / <@!id>). */
function taggedUserIds(content: string): string[] {
  return [...new Set([...content.matchAll(/<@!?(\d+)>/g)].map((m) => m[1]))];
}

/**
 * The allowedMentions and flags one posted message carries: everyone he
 * tags is pinged but the asker, who is pinged only when `pingAsker`.
 * Roles and @everyone parse as they always did.
 */
export function mentionOptions(
  content: string | null | undefined,
  delivery: ReplyDelivery,
): {
  allowedMentions: {
    parse: ("roles" | "everyone")[];
    users: string[];
    repliedUser: boolean;
  };
  flags?: number;
} {
  const users = taggedUserIds(content ?? "").filter(
    (id) => delivery.pingAsker || id !== delivery.askerId,
  );
  return {
    allowedMentions: {
      parse: ["roles", "everyone"],
      users,
      repliedUser: delivery.pingAsker,
    },
    ...(delivery.silent && { flags: MessageFlags.SuppressNotifications }),
  };
}
