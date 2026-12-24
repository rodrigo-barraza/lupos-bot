import { LINK_OR_TOKEN } from "#root/utilities/strings.ts";

const FLAGGED_WORDS = [
  // Racial slurs
  "beaner",
  "chink",
  "coon",
  "gook",
  "honkey",
  "honky",
  "kike",
  "nigger",
  "nigga",
  "niglet",
  "pajeet",
  "spic",
  "spick",
  "wetback",
  "wop",
  "dago",
  "polack",
  "kraut",
  "jap",
  "paki",
  "raghead",
  "towelhead",
  "redskin",
  "darkie",
  "pickaninny",
  "sambo",
  "jiggaboo",
  "porchmonkey",
  "zipperhead",

  // Homophobic slurs
  "fag",
  "faggot",
  "faggy",
  "faglord",
  "frociaggine",
  "dyke",
  "tranny",
  "trannies",
  "shemale",

  // Offensive terms
  "kys",

  // Mentally handicapped offensive terms
  // "retard", "retarded", "tard", "spaz", "spastic"
];

const WHITELISTED_WORDS = [
  // "nigger" / "nigga" / "niglet" false positives
  "nigeria",
  "nigerian",
  "nigerians",
  "niger",
  "nigerien",
  "nigeriens",
  "snigger",
  "sniggered",
  "sniggering",
  "sniggers",
  "denigrate",
  "denigrated",
  "denigrating",
  "denigration",
  "denigrates",
  "enigma",
  "enigmas",
  "enigmatic",
  "enigmatically",
  "benign",
  "benignly",
  "benignant",
  "niggle",
  "niggled",
  "niggling",
  "niggles",
  "sniggerer",
  "sniggerers",
  "sniggeringly",

  // "fag" / "faggot" false positives
  "leafage",
  "leafages",
  "wharfage",
  "wharfages",
  "fagot",
  "fagots",
  "fagoting",
  "faggoting",
  "fagin",
  "fagins",
  "fagan",
  "fagans",
  "fagen",
  "fagotto",
  "fagotti",
  "fagottini",
  "contrafagotto",
  "fagus",
  "nothofagus",
  "solidago",
  "antofagasta",
  "riffage",
  "staffage",
  "wharfager",
  "wharfagers",

  // "coon" false positives (the cat breed is an ALLOWED_PHRASE)
  "raccoon",
  "raccoons",
  "racoon",
  "racoons",
  "cocoon",
  "cocoons",
  "cocooned",
  "cocooning",
  "tycoon",
  "tycoons",
  "coonhound",
  "coonhounds",
  "coonskin",
  "coonskins",
  "coondog",
  "coondogs",
  "puccoon",
  "puccoons",
  "laocoon",

  // "spic" / "spick" false positives
  "despicable",
  "despicably",
  "spice",
  "spiced",
  "spices",
  "spicy",
  "spicier",
  "spiciest",
  "spicing",
  "spicily",
  "spiciness",
  "spicer",
  "spicers",
  "spicule",
  "spicules",
  "splc",
  "auspice",
  "auspicious",
  "auspiciously",
  "auspiciousness",
  "inauspicious",
  "conspicuous",
  "conspicuously",
  "inconspicuous",
  "inconspicuously",
  "suspicion",
  "suspicions",
  "suspicious",
  "suspiciously",
  "unsuspicious",
  "perspicacious",
  "perspicacity",
  "perspicuous",
  "perspicuity",
  "auspices",
  "hospice",
  "hospices",
  "aspic",
  "aspics",
  "allspice",
  "allspices",
  "spicebush",
  "spicebushes",
  "spiceberry",
  "spica",
  "spiccato",
  "spicoli",
  "splice",
  "spliced",
  "splicer",
  "splicers",
  "splices",
  "splicing",
  "splicings",
  "unspliced",
  "inauspiciously",
  "inauspiciousness",
  "conspicuousness",
  "inconspicuousness",
  "suspiciousness",
  "unsuspiciously",
  "unsuspiciousness",
  "oversuspicious",
  "perspicaciously",
  "perspicaciousness",
  "perspicuously",
  "despicableness",
  "haruspices",

  // "chink" false positives
  "pachinko",
  "pachinkos",
  "chinkapin",
  "chinkapins",

  // "jap" false positives
  "japan",
  "japanese",
  "japans",
  "jape",
  "japes",
  "japed",
  "japing",
  "japonica",
  "japonicas",
  "japery",
  "japanned",
  "japanning",
  "japheth",
  "prajapati",

  // "paki" false positives
  "pakistan",
  "pakistani",
  "pakistanis",

  // "kraut" false positives
  "sauerkraut",
  "sauerkrauts",
  "krautrock",

  // "wop" false positives
  "woop",
  "woops",
  "woopsie",
  "woopsies",
  "swoop",
  "swooped",
  "swooper",
  "swooping",
  "swoops",
  "swop",
  "swops",
  "swopped",
  "swopping",
  "twopence",
  "twopences",
  "twopenny",

  // "dago" false positives
  "dagoba",
  "dagobah",
  "dagon",
  "dagobert",
  "dagoth",
  "pedagog",
  "pedagogs",
  "pedagogy",
  "pedagogic",
  "pedagogical",
  "pedagogically",
  "pedagogies",
  "pedagogue",
  "pedagogues",
  "pedagogics",
  "pedagogist",
  "pedagogists",
  "pedagoguery",

  // "dyke" false positives
  "vandyke",
  "vandykes",
  "klondyke",
  "dike",
  "dikes",
  "diked",
  "diking",

  // "darkie" / "polack" / "honkey" / "sambo" false positives
  "darklier",
  "darkliest",
  "pollack",
  "pollacks",
  "shonky",
  "sambora",
  "sambourne",
  "zamboni",
  "zambonis",

  // "gook" false positives
  "gobbledegook",
  "gobbledygook",
  "gobbledygooks",

  // "kike" false positives
  "kilkenny",
  "kilkeel",

  // "kys" false positives
  "skyscraper",
  "skyscrapers",
  "skyscape",
  "skyscapes",
  "skyscraping",
  "skys",
  "skysail",
  "skysails",
  "whiskys",

  // "retard" / "tard" false positives (if ever re-enabled)
  "firecracker",
  "firecrackers",
  "nutcracker",
  "nutcrackers",
  "safecracker",
  "safecrackers",
  "custard",
  "custards",
  "mustard",
  "mustards",
  "leotard",
  "leotards",
  "petard",
  "petards",
  "unitard",
  "unitards",
  "tardy",
  "tardiness",
  "tardiest",
];

const CHAR_SUBSTITUTIONS = {
  a: "[a@4àáâãäåæ]",
  b: "[b8ß]",
  c: "[c(ç<]",
  e: "[e3èéêë€]",
  g: "[g69]",
  i: "[i1!|ìíîïl]",
  k: "[k]",
  l: "[l1!|i]",
  o: "[o0òóôõöø]",
  s: "[s$5zß]",
  t: "[t7+]",
  u: "[uùúûüv]",
  n: "[nñ]",
  r: "[rŕř]",
  y: "[yýÿ]",
};

const WHITELIST = new Set(WHITELISTED_WORDS);

// Text a flagged word is never looked for in: links and Discord tokens
// (ids and signatures, where a digit is a digit), colour codes, and
// phrases that only their other half makes harmless.
const UNTOUCHED_TEXT = new RegExp(
  [
    LINK_OR_TOKEN,
    "#[0-9a-f]{3,8}\\b",
    "\\bmaine[\\s-]+coons?\\b",
    "\\bdoo[\\s-]?wops?\\b",
    "\\bvan[\\s-]+dykes?\\b",
    "\\bhonky[\\s-]?tonks?\\b",
    "\\bspick[\\s-]+and[\\s-]+span\\b",
    "\\b\\d+pics?\\b",
  ].join("|"),
  "gi",
);

/** The letter a digit stands in for, to read "w00p" as the word it is. */
const DIGIT_LETTERS: Record<string, string> = {
  0: "o",
  1: "i",
  3: "e",
  4: "a",
  5: "s",
  6: "g",
  7: "t",
  8: "b",
  9: "g",
};

/**
 * Get the full word containing a match. A letter held down ("swoooop")
 * reads as two of it.
 */
function getFullWord(text: string, matchIndex: number, matchLength: number) {
  let wordStart = matchIndex;
  let wordEnd = matchIndex + matchLength;

  while (wordStart > 0 && /[a-zA-Z]/.test(text[wordStart - 1])) {
    wordStart--;
  }
  while (wordEnd < text.length && /[a-zA-Z]/.test(text[wordEnd])) {
    wordEnd++;
  }

  return text
    .slice(wordStart, wordEnd)
    .toLowerCase()
    .replace(/\d/g, (digit) => DIGIT_LETTERS[digit] ?? "")
    .replace(/[^a-z]/g, "")
    .replace(/(.)\1{2,}/g, "$1$1");
}

/**
 * Whether a match whose digits stand in for letters still reads as a word.
 * "600k" has one letter and is a number; a short match inside a mix of
 * more letters and digits ("fa6b2c") is a code.
 */
function readsAsWord(text: string, matchIndex: number, matched: string) {
  if (!/\d/.test(matched)) return true;
  if ((matched.match(/\p{L}/gu) ?? []).length < 2) return false;
  if (matched.length > 4) return true;
  const before = text.slice(0, matchIndex).match(/[a-z0-9]*$/i)?.[0] ?? "";
  const after =
    text.slice(matchIndex + matched.length).match(/^[a-z0-9]*/i)?.[0] ?? "";
  const rest = before + after;
  return !(/[a-z]/i.test(rest) && /\d/.test(rest));
}

/**
 * Creates a regex pattern that catches common evasion techniques
 */
function createEvasionPattern(word: string) {
  let pattern = "";
  const chars = word.toLowerCase().split("");

  for (let i = 0; i < chars.length; i++) {
    const char = chars[i];
    const substitution = CHAR_SUBSTITUTIONS[char as keyof typeof CHAR_SUBSTITUTIONS] || char;
    pattern += `${substitution}+`;

    if (i < chars.length - 1) {
      pattern += "[._\\*=]*";
      // pattern += '[._\\-*=]*';
    }
  }

  return pattern;
}

// NO word boundary requirement - match slurs anywhere
const FLAGGED_PATTERNS = FLAGGED_WORDS.map(
  (word) => new RegExp(createEvasionPattern(word), "gi"),
);

/**
 * Whether a match is the end of a word like "milklike", its l read as an i.
 * What else the word holds is still looked at: any noun can take a "like".
 */
function endsInKlike(text: string, matchIndex: number, matched: string) {
  return (
    /^klike$/i.test(matched) &&
    /[a-z]{2}$/i.test(text.slice(0, matchIndex)) &&
    !/^\w/.test(text.slice(matchIndex + matched.length))
  );
}

/** Where one flagged pattern really stands in the text, first to last. */
function findFlagged(text: string, pattern: RegExp) {
  const matches = [...text.matchAll(pattern)];
  if (!matches.length) return [];
  const untouched = [...text.matchAll(UNTOUCHED_TEXT)];
  return matches.filter((match) => {
    const end = match.index + match[0].length;
    return (
      !untouched.some(
        (span) =>
          match.index < span.index + span[0].length && end > span.index,
      ) &&
      readsAsWord(text, match.index, match[0]) &&
      !endsInKlike(text, match.index, match[0]) &&
      !WHITELIST.has(getFullWord(text, match.index, match[0].length))
    );
  });
}

/**
 * Removes/censors flagged words from a string
 * NOW: Catches slurs embedded in non-whitelisted words
 */
function removeFlaggedWords(string: string) {
  let result = string;

  for (const pattern of FLAGGED_PATTERNS) {
    // In reverse order, to keep the earlier indices valid
    for (const match of findFlagged(result, pattern).reverse()) {
      result =
        result.slice(0, match.index) +
        `||${"*".repeat(match[0].length)}||` +
        result.slice(match.index + match[0].length);
    }
  }

  return result;
}

/**
 * Check if string contains any flagged words
 */
function containsFlaggedWords(string: string) {
  return FLAGGED_PATTERNS.some(
    (pattern) => findFlagged(string, pattern).length > 0,
  );
}

const CensorService = {
  removeFlaggedWords,
  containsFlaggedWords,
};

export default CensorService;
