// ============================================================
// ReplyDelivery — whose phone buzzes when Lupos answers
// ============================================================
// A person in a live conversation doesn't ping whoever they answer: they
// are right there, reading. Discord pings the asker twice over, once for
// the reply itself and once for the <@id> tag his persona writes, and a
// buzz for every quip is how members came to block him. So his replies
// never ping their asker, nor whoever a reply lands under (a right-click
// ask replies to someone else's message), nor anyone else he tags: a
// name in his reply is a mention you can click, not a buzz. Roles and
// @everyone never ping either. An unaddressed (ambient) interjection
// also posts as a silent message.
// ============================================================

import { MessageFlags } from "discord.js";

export interface ReplyDelivery {
  /** Nobody addressed him: post silently as well. */
  ambient: boolean;
}

/** A reply that pings no one: his refusals, fallbacks and notices. */
export const NO_PING = Object.freeze({
  allowedMentions: { parse: [] as never[], repliedUser: false },
});

/** The allowedMentions and flags one posted message of a reply carries. */
export function mentionOptions(delivery: ReplyDelivery): {
  allowedMentions: { parse: never[]; users: never[]; repliedUser: false };
  flags?: number;
} {
  return {
    allowedMentions: { parse: [], users: [], repliedUser: false },
    ...(delivery.ambient && { flags: MessageFlags.SuppressNotifications }),
  };
}
