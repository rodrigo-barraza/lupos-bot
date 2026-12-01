// ============================================================
// LaughOnlyMessages — delete a listed member's laugh-only posts
// ============================================================
// A member on the USER_IDS_LAUGH_ONLY_DELETED list (Mongo-backed, edited
// through /bot/settings) has every NEW message that is nothing but
// laughter — "lmao", "lol", "haha", "kek", "rofl", "xd", 😂 … in any
// spelling, repetition or mix — deleted as it arrives, and a laugh with
// one word before or after it ("what lmao", "lol ok") goes the same way.
// A second word, a word between laughs, an emoji or emote that is not a
// laugh, an attachment or a sticker keeps the message.
// This needs the message's text. While Discord withholds it (no
// MessageContent intent), LaughOnlyAutoMod has AutoMod find the laughs.
// ============================================================

import type { Message } from "discord.js";

/** One token of laughter, whole-token match, case-insensitive. */
const LAUGH_TOKEN = new RegExp(
  "^(?:" +
    [
      "l+(?:o+l+)+[sz]?", // lol lool lolol lolll lolz
      "l+m+f*a+o+[sz]?", // lmao lmfao lmaooo lmaos
      "r+o+t?f+l+(?:m+f*a+o+)?", // rofl rotfl roflmao
      "k+(?:e+k+)+w?", // kek kekw kekek
      "a?(?:[hj][ae]+){2,}[hj]?", // haha hehe jaja ahaha hahah jeje
      "[hj]a+h?", // ha hah ja
      "heh+", // heh
      "x+d+", // xd xdd
      "l+u+l+z?", // lul lulz
      "l+e+l+z?", // lel
      "l+a+w+l+", // lawl
    ].join("|") +
    ")$",
  "i",
);

/** Custom Discord emotes (`<:KEKW:123>`) whose NAME reads as a laugh. */
const LAUGH_EMOTE_NAME = /(kek|lu+l|lmao|lol|rofl|laugh|haha|jaja|xd)/i;

/** Unicode emoji that mean "that was funny". */
const LAUGH_EMOJI = /[\u{1F602}\u{1F923}\u{1F606}\u{1F639}\u{1F480}]/gu; // 😂 🤣 😆 😹 💀

const CUSTOM_EMOTE = /<a?:(\w+):\d+>/g;
const VARIATION_SELECTORS = /[\u{FE0F}\u{200D}]/gu;
/** Whitespace, punctuation and the ASCII symbols people pad laughs with. */
const SEPARATORS = /[\s\p{P}~^+=<>|$`]+/u;
/**
 * A word: the letters, marks and digits of Rust's `\w`, which the AutoMod
 * patterns use — not an emoji or a symbol.
 */
const WORD = /^[\p{Alphabetic}\p{M}\p{Nd}]+$/u;

/** The message split into tokens, with emotes and emoji read as laughs or not. */
function tokenize(content: string): string[] {
  const normalized = content
    .replace(CUSTOM_EMOTE, (_whole, name: string) =>
      LAUGH_EMOTE_NAME.test(name) ? " lol " : ` :${name}: `,
    )
    .replace(VARIATION_SELECTORS, "")
    .replace(LAUGH_EMOJI, " lol ");
  return normalized.split(SEPARATORS).filter(Boolean);
}

/**
 * True when `content` is nothing but laughter (at least one laugh token,
 * and every token a laugh). Media attached to the message disqualifies it.
 */
export function isLaughOnlyMessage(
  content: string | null | undefined,
  options: { hasMedia?: boolean } = {},
): boolean {
  if (options.hasMedia) return false;
  if (!content) return false;

  const tokens = tokenize(content);
  return tokens.length > 0 && tokens.every((token) => LAUGH_TOKEN.test(token));
}

/**
 * True when `content` is laughter with one word before or after it ("what
 * lmao", "lol ok", "lmao cringe"): every token is a laugh but the first or
 * the last, and that one is a word. An emote whose name does not laugh is
 * not a word, so it keeps the message, as an emoji does. Media attached
 * to the message disqualifies it.
 */
export function isLaughWithOneWord(
  content: string | null | undefined,
  options: { hasMedia?: boolean } = {},
): boolean {
  if (options.hasMedia) return false;
  if (!content) return false;
  for (const [, name] of content.matchAll(CUSTOM_EMOTE)) {
    if (!LAUGH_EMOTE_NAME.test(name)) return false;
  }

  const tokens = tokenize(content);
  const laughs = tokens.map((token) => LAUGH_TOKEN.test(token));
  if (laughs.filter((laugh) => !laugh).length !== 1) return false;
  const at = laughs.indexOf(false);
  return (
    tokens.length > 1 &&
    (at === 0 || at === tokens.length - 1) &&
    WORD.test(tokens[at])
  );
}

/** True when the laugh-only rule takes `content`: a bare laugh, or a laugh with one word. */
export function isLaughMessage(
  content: string | null | undefined,
  options: { hasMedia?: boolean } = {},
): boolean {
  return (
    isLaughOnlyMessage(content, options) || isLaughWithOneWord(content, options)
  );
}

/**
 * Delete `message` if it is a laugh (isLaughMessage). Returns true when it
 * was deleted, false when it was kept (not a laugh, or Discord refused the
 * delete — the message then flows through the pipeline as usual).
 */
export async function deleteIfLaugh(message: Message): Promise<boolean> {
  const hasMedia =
    (message.attachments?.size ?? 0) > 0 || (message.stickers?.size ?? 0) > 0;
  if (!isLaughMessage(message.content, { hasMedia })) return false;
  try {
    await message.delete();
    console.log(
      `🤐 [LaughOnlyMessages] Deleted laugh message ${message.id} from ${message.author?.tag ?? message.author?.id}: ${JSON.stringify(message.content)}`,
    );
    return true;
  } catch (error: unknown) {
    console.log(
      `Error deleting laugh message ${message.id} from ${message.author?.id}:`,
      error,
    );
    return false;
  }
}

const LaughOnlyMessages = {
  isLaughOnlyMessage,
  isLaughWithOneWord,
  isLaughMessage,
  deleteIfLaugh,
};
export default LaughOnlyMessages;
