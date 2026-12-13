// ============================================================
// ReplyDelivery — whose phone buzzes when Lupos answers
// ============================================================
// A person in a live conversation doesn't ping whoever they answer: they
// are right there, reading. Discord pings the asker twice over, once for
// the reply itself and once for the <@id> tag his persona writes, and a
// buzz for every quip is how members came to block him. So his replies
// never ping their asker, nor whoever a reply lands under (a right-click
// ask replies to someone else's message), nor anyone else he tags unless
// the asker asked him to ping them ("rank chatters and @ them"); roles
// and @everyone never are. An unaddressed (ambient) interjection pings nobody at all
// and posts as a silent message.
// ============================================================

import { MessageFlags } from "discord.js";

export interface ReplyDelivery {
  /** The member he is answering. */
  askerId: string;
  /** Nobody addressed him: ping no one, post silently. */
  ambient: boolean;
  /** The asker asked him to ping the people he names (asksToPing). */
  pingTagged?: boolean;
}

/** Whether a message asks Lupos to ping the people his answer names. */
export function asksToPing(content: string | null | undefined): boolean {
  return /\b(ping|tag|mention)\b|@\s*(them|em|everyone|each|all|the)\b/i.test(
    content ?? "",
  );
}

/** A reply that pings no one: his refusals, fallbacks and notices. */
export const NO_PING = Object.freeze({
  allowedMentions: { parse: [] as never[], repliedUser: false },
});

/** The users a message's text tags (<@id> / <@!id>). */
function taggedUserIds(content: string): string[] {
  return [...new Set([...content.matchAll(/<@!?(\d+)>/g)].map((m) => m[1]))];
}

/** The allowedMentions and flags one posted message of a reply carries. */
export function mentionOptions(
  content: string | null | undefined,
  delivery: ReplyDelivery,
): {
  allowedMentions: { parse: never[]; users: string[]; repliedUser: false };
  flags?: number;
} {
  const users =
    delivery.ambient || !delivery.pingTagged
      ? []
      : taggedUserIds(content ?? "").filter((id) => id !== delivery.askerId);
  return {
    allowedMentions: { parse: [], users, repliedUser: false },
    ...(delivery.ambient && { flags: MessageFlags.SuppressNotifications }),
  };
}
