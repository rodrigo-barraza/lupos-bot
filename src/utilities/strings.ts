// ============================================================
// String utilities — mention fixing, superscript, misc text.
// ============================================================

/**
 * A web address, as a regular-expression source. It ends at white space,
 * at an angle bracket, and where the Markdown around it goes on: at the
 * `](` after a label, and at a closing parenthesis it did not open itself.
 */
export const WEB_ADDRESS =
  "https?://(?:\\((?:[^\\s<>()]|\\([^\\s<>()]*\\))*\\)|\\](?!\\()|[^\\s<>()\\]])+";

/**
 * A link, or a whole Discord token — `<@ID>`, `<@!ID>`, `<@&ID>`, `<#ID>`,
 * `<:name:ID>`, `<a:name:ID>`, `</command:ID>`, `<t:SECONDS:R>` — as a
 * regular-expression source. Text that is repaired, censored or cut goes
 * around these: a change inside one leaves broken text in the channel.
 */
export const LINK_OR_TOKEN =
  `${WEB_ADDRESS}|` +
  "<(?:@[!&]?\\d+|#\\d+|a?:\\w+:\\d+|/[^:>]+:\\d+|t:-?\\d+(?::\\w)?)>";

/** A labelled link, or one whose preview `<…>` holds back, with its marks. */
export const MARKED_LINK = `\\[[^\\]\\n]*\\]\\(<?${WEB_ADDRESS}>?\\)|<${WEB_ADDRESS}>`;

const CHARACTERS = new Intl.Segmenter("en", { granularity: "grapheme" });

/**
 * The last place at or before `at` to cut the text without splitting what
 * a reader sees as one character: an emoji of several parts, a flag, a
 * letter and its accents.
 */
export function characterBoundary(text: string, at: number): number {
  return CHARACTERS.segment(text).containing(at)?.index ?? at;
}

const MENTIONS_TO_FIX = new RegExp(
  `(?<whole>${LINK_OR_TOKEN})` +
    "|<(?<emoji>\\w+):(?<emojiId>\\d{17,20})>" +
    "|(?<!\\d)(?<orphan>\\d{17,20})>" +
    "|@(?<bare>\\d{17,20})(?!\\d)",
  "g",
);

/**
 * Repair the mention and emoji syntax the AI sometimes drops: a bare
 * "@124296008548089858", an orphaned "166745313258897409>" (its "<@"
 * missing) and an emoji without its first colon ("<kek:1065…>"). Discord
 * ids are 17-20 digits. Links and tokens already whole are left alone.
 */
export function fixBareMentions(string: string) {
  return string.replace(MENTIONS_TO_FIX, (matched, ...rest) => {
    const { whole, emoji, emojiId, orphan, bare } = rest.at(-1) as Record<
      string,
      string | undefined
    >;
    if (whole) return matched;
    return emoji ? `<:${emoji}:${emojiId}>` : `<@${orphan ?? bare}>`;
  });
}

export function removeMentions(string: string) {
  return string
    .replace(/@here/g, "꩜here")
    .replace(/@everyone/g, "꩜everyone")
    .replace(/@horde/g, "꩜horde")
    .replace(/@alliance/g, "꩜alliance")
    .replace(/@Guild Leader - Horde/g, "꩜Guild Leader - Horde")
    .replace(/@Guild Leader - Alliance/g, "꩜Guild Leader - Alliance")
    .replace(/@Guild Officer - Horde/g, "꩜Guild Officer - Horde")
    .replace(/@Guild Officer - Alliance/g, "꩜Guild Officer - Alliance");
}

export function convertToSuperScript(string: string) {
  const superScriptMap: Record<string, string> = {
    0: "⁰",
    1: "¹",
    2: "²",
    3: "³",
    4: "⁴",
    5: "⁵",
    6: "⁶",
    7: "⁷",
    8: "⁸",
    9: "⁹",
    a: "ᵃ",
    b: "ᵇ",
    c: "ᶜ",
    d: "ᵈ",
    e: "ᵉ",
    f: "ᶠ",
    g: "ᵍ",
    h: "ʰ",
    i: "ⁱ",
    j: "ʲ",
    k: "ᵏ",
    l: "ˡ",
    m: "ᵐ",
    n: "ⁿ",
    o: "ᵒ",
    p: "ᵖ",
    q: "ᑫ",
    r: "ʳ",
    s: "ˢ",
    t: "ᵗ",
    u: "ᵘ",
    v: "ᵛ",
    w: "ʷ",
    x: "ˣ",
    y: "ʸ",
    z: "ᶻ",
    A: "ᴬ",
    B: "ᴮ",
    C: "ᶜ",
    D: "ᴰ",
    E: "ᴱ",
    F: "ᶠ",
    G: "ᴳ",
    H: "ᴴ",
    I: "ᴵ",
    J: "ᴶ",
    K: "ᴷ",
    L: "ᴸ",
    M: "ᴹ",
    N: "ᴺ",
    O: "ᴼ",
    P: "ᴾ",
    Q: "Q",
    R: "ᴿ",
    S: "ˢ",
    T: "ᵀ",
    U: "ᵁ",
    V: "ⱽ",
    W: "ᵂ",
    X: "ˣ",
    Y: "ʸ",
    Z: "ᶻ",
    "+": "⁺",
    "-": "⁻",
    "=": "⁼",
    "(": "⁽",
    ")": "⁾",
    ".": "˙",
    ",": "̓",
    " ": " ",
  };
  return string
    .split("")
    .map((char) => superScriptMap[char] || char)
    .join("");
}

/** Return a random wolf howl, e.g. "Awoooo!". */
export function howl() {
  let howl = "Aw";
  const randomize = Math.floor(Math.random() * 10) + 1;
  for (let i = 0; i < randomize; i++) {
    howl = howl + "o";
  }
  howl = howl + "!";
  return howl;
}
