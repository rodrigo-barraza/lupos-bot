// ============================================================
// LookRecord — what Lupos keeps of how a member looks, and its rules
// ============================================================
// A look is a handful of traits, never a written summary: what a drawing
// is told is put together from them each time (LookWords), so nothing
// drifts by being rewritten. Everything here is pure; LookStore writes it.
// ============================================================

import { ActionError } from "#root/services/discord/AgentActionGuards.ts";

export const LOOK_PARTS = ["body", "face", "hair", "clothes", "extras"];
export type LookPart = "body" | "face" | "hair" | "clothes" | "extras";

/** In place of the person's own part, or on top of it. */
export type LookEffect = "replaces" | "adds";

/**
 * Who a trait comes from: the person themself, another member who told him,
 * Lupos (noticed or invented), or the server lore he was written with.
 */
export type LookOrigin = "subject" | "member" | "lupos" | "lore";

export interface LookSource {
  messageId: string;
  channelId: string;
}

export interface LookTrait {
  part: LookPart;
  text: string;
  effect: LookEffect;
  origin: LookOrigin;
  /** Who said it, by user id; null for his own and for lore. */
  by: string | null;
  /** The subject set it: nobody else changes it until they release it. */
  held: boolean;
  /** Nobody said it: he made it up. */
  invented: boolean;
  sources: LookSource[];
  setAt: Date;
  lastSeenAt: Date;
}

/** The picture the person gave of themself, as a data: URI's parts. */
export interface LookPhoto {
  data: string;
  mimeType: string;
  messageId: string;
  channelId: string;
  givenAt: Date;
}

/** Why nothing is kept: they asked for that, or they are under age. */
export type LookOff = "subject" | "minor";

export interface PersonLook {
  guildId: string;
  userId: string;
  /** Goes up with every write; a write built on an older one is refused. */
  revision: number;
  traits: LookTrait[];
  /** Ideas the subject struck, newest last. */
  blocked: string[];
  photo: LookPhoto | null;
  /** Only the subject may change it. */
  locked: boolean;
  off: LookOff | null;
  /** When it was last erased: nothing said before counts any more. */
  erasedAt: Date | null;
}

export const LOOK_LIMITS = {
  textMaxCharacters: 120,
  extras: 3,
  blocked: 20,
  /** Messages one person may change looks with, in a day. */
  changingMessagesPerDay: 5,
  /** Changes one message may make. */
  changesPerMessage: 10,
  /** Traits of his own invention a person carries at once. */
  inventions: 2,
  /** How long a trait nobody told him is drawn after it was last seen… */
  drawnDays: 60,
  /** …how long it is only hinted at after that… */
  hintedDays: 30,
  /** …and how long he leaves a told replacement alone. */
  toldReplacementDays: 60,
};

/** The messages these traits came from. */
export const sourcesOf = (traits: LookTrait[]): string[] =>
  traits.flatMap(({ sources }) => sources.map(({ messageId }) => messageId));

export const DAY_MS = 24 * 60 * 60 * 1000;

export function emptyLook(guildId: string, userId: string): PersonLook {
  return {
    guildId,
    userId,
    revision: 0,
    traits: [],
    blocked: [],
    photo: null,
    locked: false,
    off: null,
    erasedAt: null,
  };
}

/** Nothing worth a document: as if he had never been told anything. */
export function isBlankLook(look: PersonLook): boolean {
  return (
    !look.traits.length &&
    !look.blocked.length &&
    !look.photo &&
    !look.locked &&
    !look.off &&
    !look.erasedAt
  );
}

export type TraitStrength = "drawn" | "hinted" | "gone";

/** What he noticed or made up fades by its date; what he was told stays. */
export function strengthOf(trait: LookTrait, now: number): TraitStrength {
  if (trait.origin !== "lupos") return "drawn";
  const days = (now - trait.lastSeenAt.getTime()) / DAY_MS;
  if (days <= LOOK_LIMITS.drawnDays) return "drawn";
  return days <= LOOK_LIMITS.drawnDays + LOOK_LIMITS.hintedDays
    ? "hinted"
    : "gone";
}

/** The traits a drawing still takes from, in the order of the parts. */
export function liveTraits(look: PersonLook, now = Date.now()): LookTrait[] {
  if (look.off) return [];
  return look.traits
    .filter((trait) => strengthOf(trait, now) !== "gone")
    .sort((a, b) => LOOK_PARTS.indexOf(a.part) - LOOK_PARTS.indexOf(b.part));
}

export const sameWords = (one: string, other: string) =>
  one.trim().toLowerCase() === other.trim().toLowerCase();

/** Who is asking for a change, as far as the rules care. */
export interface LookAsker {
  isSubject: boolean;
  /** May strike and clear for others (Manage Messages). */
  isModerator: boolean;
}

/** Refuses a change of this part by this person, with the reason to give. */
export function assertMayChange(
  look: PersonLook,
  part: LookPart,
  { isSubject }: LookAsker,
): void {
  if (look.off) {
    throw new ActionError(403, "their look is switched off");
  }
  if (isSubject) return;
  if (look.locked) throw new ActionError(403, "locked by them");
  // Someone's own extras stay beside the ones others give them.
  const held = look.traits.some((trait) => trait.part === part && trait.held);
  if (held && part !== "extras") {
    throw new ActionError(403, `they set their own ${part}`);
  }
}

/** What a change was worked out on, before it was checked and written. */
export interface LookBasis {
  blocked: string[];
  since: Date;
}

/** Refuses a change whose check an erasure or a strike has since overtaken. */
export function assertStillHolds(
  { blocked, erasedAt }: PersonLook,
  basis: LookBasis,
): void {
  if (erasedAt && erasedAt > basis.since) {
    throw new ActionError(409, "their look was erased meanwhile");
  }
  if (blocked.some((idea) => !basis.blocked.includes(idea))) {
    throw new ActionError(409, "they struck something meanwhile");
  }
}

/**
 * The look with this part told anew: a part has one trait, the extras up to
 * three. What the subject set of the extras stays when someone else tells
 * them, and counts toward the three; one told again is not kept twice. No
 * traits takes the part away.
 */
export function withPart(
  look: PersonLook,
  part: LookPart,
  told: LookTrait[],
  { isSubject }: Pick<LookAsker, "isSubject">,
): PersonLook {
  const stays = (trait: LookTrait) =>
    trait.part !== part || (!isSubject && trait.held);
  const kept = look.traits.filter(stays);
  const anew = told.filter(
    ({ text }) =>
      !kept.some((trait) => trait.part === part && sameWords(trait.text, text)),
  );
  const room =
    LOOK_LIMITS.extras - kept.filter((trait) => trait.part === part).length;
  if (part === "extras" && anew.length > room) {
    throw new ActionError(
      400,
      room > 0
        ? `only ${room} more extra${room === 1 ? "" : "s"} fit`
        : "they set all their own extras",
    );
  }
  return { ...look, traits: [...kept, ...anew] };
}

/** Whether changing this part would take anything away. */
export function hasPart(
  look: PersonLook,
  part: LookPart,
  { isSubject }: Pick<LookAsker, "isSubject">,
): boolean {
  return look.traits.some(
    (trait) => trait.part === part && (isSubject || !trait.held),
  );
}

/** The one trait these words name: a part, or an extra by its own words. */
export function traitNamed(look: PersonLook, words: string): LookTrait {
  const exact = look.traits.filter(
    (trait) => sameWords(trait.text, words) || sameWords(trait.part, words),
  );
  const close = exact.length
    ? exact
    : look.traits.filter((trait) =>
        trait.text.toLowerCase().includes(words.trim().toLowerCase()),
      );
  const [first] = close;
  if (first && close.every(({ text }) => sameWords(text, first.text))) {
    return first;
  }
  throw new ActionError(
    close.length ? 409 : 404,
    close.length
      ? "that could be more than one thing"
      : "there is no such thing in their look",
  );
}

/** The look without this trait, its idea barred from coming back. */
export function withoutStruck(look: PersonLook, struck: LookTrait): PersonLook {
  const others = look.blocked.filter((idea) => !sameWords(idea, struck.text));
  return {
    ...look,
    traits: look.traits.filter(({ text }) => !sameWords(text, struck.text)),
    blocked: [...others, struck.text].slice(-LOOK_LIMITS.blocked),
  };
}

/** Nothing kept but when that was and, when kept off, why. */
export function erased(look: PersonLook, off: LookOff | null): PersonLook {
  return {
    ...emptyLook(look.guildId, look.userId),
    revision: look.revision,
    off,
    erasedAt: new Date(),
  };
}

/** The traits a nightly change may put in place of, or beside, the others. */
export function mayDevelop(
  look: PersonLook,
  { part, effect }: Pick<LookTrait, "part" | "effect">,
  now: number,
): boolean {
  if (look.off || look.locked) return false;
  const current = look.traits.filter((trait) => trait.part === part);
  if (part === "extras") return true;
  return !current.some(
    (trait) =>
      trait.held ||
      // A told replacement is somebody's joke still being told.
      ((trait.origin === "member" || trait.origin === "lore") &&
        (trait.effect === "replaces" || effect === "replaces") &&
        now - trait.setAt.getTime() < LOOK_LIMITS.toldReplacementDays * DAY_MS),
  );
}

/**
 * The look with one trait of his own. An extra that is there already stays
 * as it is, and a new one takes the place of his oldest when all three are
 * taken; null when none of them is his.
 */
export function withOwnTrait(
  look: PersonLook,
  trait: LookTrait,
): PersonLook | null {
  if (trait.part !== "extras") {
    const others = look.traits.filter((other) => other.part !== trait.part);
    return { ...look, traits: [...others, trait] };
  }
  const extras = look.traits.filter((other) => other.part === "extras");
  if (extras.some(({ text }) => sameWords(text, trait.text))) return look;
  if (extras.length < LOOK_LIMITS.extras) {
    return { ...look, traits: [...look.traits, trait] };
  }
  const [oldest] = extras
    .filter((other) => other.origin === "lupos")
    .sort((a, b) => a.lastSeenAt.getTime() - b.lastSeenAt.getTime());
  if (!oldest) return null;
  return {
    ...look,
    traits: [...look.traits.filter((other) => other !== oldest), trait],
  };
}

export const inventionsIn = (look: PersonLook, now: number): number =>
  liveTraits(look, now).filter((trait) => trait.invented).length;
