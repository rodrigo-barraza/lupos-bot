// ============================================================
// WordCounter — the words a member uses, and how often
// ============================================================
// One tokeniser for /wordcloud and GET /guild/word-frequencies, so both
// name the same words. Words are Unicode letters in any script, curly
// apostrophes read as straight ones ("don’t" is one word, and filler),
// and links, mentions, emoji and requests to the bot are left out.
// ============================================================

export interface WordFrequency {
  text: string;
  value: number;
}

// Contractions typed without their apostrophe are listed here; with it,
// isFiller recognises them by their first part. "ill", "well", "shell" and
// the like are words of their own, so they are not listed.
const STOP_WORDS = new Set(
  `the be to of and a in that have i it for not on with he as you do at this
  but his by from they we say her she or an will my one all would there their
  what so up out if about who get which go me when make can like time no just
  him know take into year your some could them than then now only its also back
  after use how our even want any these give most us is was are been has had
  were did am should does doing being having here where why too very more those
  such because while until since each both every other else over again off down
  before between through during against got let yours mine ours theirs myself
  yourself himself herself itself themselves whose whom might must shall
  im ive id youre youve youll youd hes shes theyre theyve theyll theyd weve
  thats whats whos wheres hows theres heres lets yall
  dont doesnt didnt isnt wasnt arent werent aint cant couldnt wont wouldnt
  shouldnt havent hasnt hadnt mustnt`
    .split(/\s+/)
    .filter(Boolean),
);

const APOSTROPHES = /[’‘ʼ＇´`]/g;

const DISCORD_MARKUP =
  /<(?:a?:\w+:\d+|@[!&]?\d+|#\d+|t:-?\d+(?::\w)?|\/[^>:]+:\d+|id:\w+)>/g;

// A domain without https:// needs one of these endings or a path, or
// "wait.what" (a missing space) would count as a link. Endings that would
// rather be the start of a sentence ("it", "so", "us", "live") are left out.
const DOMAIN_ENDINGS =
  `com net org gov edu info biz io co dev app ai me tv gg fm ly sh cc xyz wiki
  eu uk ca au nz ie de fr es pt nl ch pl ru ua se dk cz gr tr il br mx cl jp kr
  cn tw hk sg`
    .split(/\s+/)
    .join("|");
const LINKS = [
  /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi,
  /\bwww\.\S+/gi,
  new RegExp(
    `\\b(?:[a-z0-9-]+\\.)+(?:(?:(?:co|com|net|org|gov|edu|ac)\\.[a-z]{2}|${DOMAIN_ENDINGS})\\b(?:[/?#:]\\S*)?|[a-z]{2,6}/\\S*)`,
    "gi",
  ),
];

const WORDS = /[\p{L}\p{M}\p{N}]+(?:['-][\p{L}\p{M}\p{N}]+)*/gu;

// Scripts written without spaces, where a whole sentence is one run.
const UNSPACED_SCRIPT =
  /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}]/u;
// One written character of these is a syllable or more.
const DENSE_SCRIPT =
  /[\p{sc=Hangul}\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}]/u;

const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });

function splitUnspaced(run: string): string[] {
  if (!UNSPACED_SCRIPT.test(run)) return [run];
  return [...wordSegmenter.segment(run)]
    .filter((segment) => segment.isWordLike)
    .map((segment) => segment.segment);
}

function isFiller(word: string): boolean {
  if (STOP_WORDS.has(word)) return true;
  if (!word.includes("'")) return false;
  // "don't", "won't"; "that's", "they're", "I'll", "we've", "y'all"
  return (
    word.endsWith("n't") ||
    STOP_WORDS.has(word.slice(0, word.indexOf("'"))) ||
    STOP_WORDS.has(word.replaceAll("'", ""))
  );
}

function isCounted(word: string): boolean {
  const shortest = DENSE_SCRIPT.test(word) ? 2 : 3;
  return [...word].length >= shortest && /\p{L}/u.test(word) && !isFiller(word);
}

/** The words of one message that count, lower-cased, repeats included. */
export function extractWords(content: string): string[] {
  let text = content.replace(DISCORD_MARKUP, " ");
  for (const link of LINKS) text = text.replace(link, " ");
  text = text.replace(APOSTROPHES, "'").normalize("NFKC").toLowerCase();
  return (text.match(WORDS) ?? []).flatMap(splitUnspaced).filter(isCounted);
}

/** A command or an image prompt: words for a bot, not conversation. */
export function isBotRequest(content: string, botUserId?: string): boolean {
  const text = content.trim();
  return (
    /^[!/.?$#\-+=~]/.test(text) ||
    Boolean(
      botUserId &&
      (text.includes(`<@${botUserId}>`) || text.includes(`<@!${botUserId}>`)),
    ) ||
    /^(draw|redraw|paint|generate|image|play)\b/i.test(text) ||
    /\b(draw|redraw|photorealistic|hyper-realistic|hyperrealistic|aspect ratio|aspect-ratio)\b/i.test(
      text,
    )
  );
}

/**
 * Counts words message by message, so a caller can stream a member's whole
 * history through it instead of holding it in memory.
 */
export class WordCounter {
  /** Messages that gave at least one of the words. */
  messages = 0;
  readonly #botUserId: string | undefined;
  // A Map: on a plain object "constructor" already has a value.
  readonly #counts = new Map<string, number>();

  constructor(botUserId?: string) {
    this.#botUserId = botUserId;
  }

  add(content: unknown): void {
    if (typeof content !== "string" || !content.trim()) return;
    if (isBotRequest(content, this.#botUserId)) return;
    const words = extractWords(content);
    if (words.length > 0) this.messages++;
    for (const word of words) {
      this.#counts.set(word, (this.#counts.get(word) ?? 0) + 1);
    }
  }

  /** The `limit` most used words, most used first. */
  top(limit: number): WordFrequency[] {
    return [...this.#counts]
      .map(([text, value]) => ({ text, value }))
      .sort((first, second) => second.value - first.value)
      .slice(0, limit);
  }
}
