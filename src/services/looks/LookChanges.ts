// ============================================================
// LookChanges — a member telling Lupos how somebody looks
// ============================================================
// What change_discord_look and manage_discord_look do. The conversation,
// the person asking and the message they asked in come from the turn
// (tools-service's trusted headers), never from the model, and the message
// is read again here: it must be theirs.
// ============================================================

import { PermissionFlagsBits } from "discord.js";
import type { Client, Guild, GuildMember } from "discord.js";

import {
  type ActionBody,
  type ActionContext,
  ActionError,
  fetchMember,
  readSnowflake,
  readText,
  resolveActionContext,
} from "#root/services/discord/AgentActionGuards.ts";
import { mayBeRepeated } from "#root/services/discord/ChannelVisibility.ts";
import { assertKeepable } from "#root/services/looks/LookCheck.ts";
import {
  assertWithinLimits,
  recordAttempt,
} from "#root/services/looks/LookLedger.ts";
import { resolveLookReader } from "#root/services/looks/LookReaders.ts";
import {
  assertMayChange,
  assertStillHolds,
  erased,
  hasPart,
  LOOK_LIMITS,
  LOOK_PARTS,
  type LookAsker,
  type LookEffect,
  type LookPart,
  type LookTrait,
  type PersonLook,
  sameWords,
  sourcesOf,
  strengthOf,
  traitNamed,
  withoutStruck,
  withPart,
} from "#root/services/looks/LookRecord.ts";
import {
  assertStillPosted,
  forgetTracesOf,
  readLook,
  updateLook,
} from "#root/services/looks/LookStore.ts";
import { messagesTelling } from "#root/services/looks/LookTurns.ts";
import { plainWords } from "#root/services/looks/LookWords.ts";

interface LookRequest extends ActionContext {
  sourceMessageId: string;
  subject: GuildMember;
  asker: LookAsker;
}

async function subjectOf(guild: Guild, userId: unknown): Promise<GuildMember> {
  const subject = await fetchMember(guild, readSnowflake(userId, "userId"));
  if (!subject)
    throw new ActionError(404, "That isn't a member of this server.");
  if (subject.user.bot) throw new ActionError(400, "Bots don't get looks.");
  return subject;
}

const askerOf = (requester: GuildMember, subject: GuildMember): LookAsker => ({
  isSubject: requester.id === subject.id,
  isModerator: requester.permissions.has(PermissionFlagsBits.ManageMessages),
});

/** Who asks for what, in a message they posted in this conversation. */
async function resolveRequest(
  client: Client,
  body: ActionBody,
): Promise<LookRequest> {
  const context = await resolveActionContext(client, body);
  const { guild, channel, requester } = context;
  if (requester.user.bot)
    throw new ActionError(403, "Bots can't change looks.");
  if (!body.sourceMessageId) {
    throw new ActionError(
      403,
      "A look only changes when a member asks Lupos for it in a message.",
    );
  }
  const sourceMessageId = readSnowflake(
    body.sourceMessageId,
    "sourceMessageId",
  );
  const source = await channel.messages
    .fetch(sourceMessageId)
    .catch(() => null);
  if (source?.author.id !== requester.id) {
    throw new ActionError(403, "The message asking for that is gone.");
  }
  const subject = await subjectOf(guild, body.userId);
  return {
    ...context,
    sourceMessageId,
    subject,
    asker: askerOf(requester, subject),
  };
}

function readPart(value: unknown): LookPart {
  if (!LOOK_PARTS.includes(value as LookPart)) {
    throw new ActionError(400, `part must be one of ${LOOK_PARTS.join(", ")}.`);
  }
  return value as LookPart;
}

function readEffect(value: unknown): LookEffect {
  if (value === undefined || value === null || value === "") return "adds";
  if (value !== "replaces" && value !== "adds") {
    throw new ActionError(400, "effect must be replaces or adds.");
  }
  return value;
}

/** The things a look says: one for a part, up to three for the extras. */
function readTexts(value: unknown, part: LookPart): string[] {
  if (typeof value !== "string") {
    throw new ActionError(400, "look is required; an empty one removes it.");
  }
  const said = part === "extras" ? value.split(/[;\n]/) : [value];
  const texts = said
    .map(plainWords)
    .filter(
      (text, index, all) =>
        text && all.findIndex((other) => sameWords(other, text)) === index,
    );
  if (texts.length > LOOK_LIMITS.extras) {
    throw new ActionError(400, `only ${LOOK_LIMITS.extras} extras fit`);
  }
  if (texts.some((text) => text.length > LOOK_LIMITS.textMaxCharacters)) {
    throw new ActionError(
      400,
      `it is longer than ${LOOK_LIMITS.textMaxCharacters} characters`,
    );
  }
  return texts;
}

const attemptBy = (
  { guild, channel, requester, subject, sourceMessageId }: LookRequest,
  action: string,
) => ({
  guildId: guild.id,
  userId: subject.id,
  subjectName: plainWords(subject.displayName),
  requesterUserId: requester.id,
  sourceMessageId,
  channelId: channel.id,
  action,
});

/** Set or remove one part of somebody's look: change_discord_look. */
export async function changeLook(
  client: Client,
  body: ActionBody,
): Promise<Record<string, unknown>> {
  const request = await resolveRequest(client, body);
  const { guild, channel, requester, subject, sourceMessageId, asker } =
    request;
  const part = readPart(body.part);
  const effect = part === "extras" ? "adds" : readEffect(body.effect);
  const look = typeof body.look === "string" ? plainWords(body.look) : "";
  const since = new Date();
  return recordAttempt(
    {
      ...attemptBy(request, "tell"),
      part,
      look: look.slice(0, LOOK_LIMITS.textMaxCharacters * LOOK_LIMITS.extras),
      effect,
    },
    async () => {
      const texts = readTexts(body.look, part);
      // Now, before a follow-up he hasn't read can seem to have said it.
      const toldIn = texts.map((text) =>
        messagesTelling(sourceMessageId, text),
      );
      if (!(await mayBeRepeated(channel))) {
        throw new ActionError(403, "looks only change in public channels");
      }
      await assertWithinLimits(requester.id, sourceMessageId);
      const before = await readLook(guild.id, subject.id);
      assertMayChange(before, part, asker);
      if (!texts.length && !hasPart(before, part, asker)) {
        throw new ActionError(404, `there was no ${part} to remove`);
      }
      const broughtBack = texts.length
        ? await assertKeepable({ part, texts, effect }, before.blocked, asker)
        : null;
      const told = texts.map((text, index): LookTrait => {
        const now = new Date();
        return {
          part,
          text,
          effect,
          origin: asker.isSubject ? "subject" : "member",
          by: requester.id,
          held: asker.isSubject,
          invented: false,
          sources: toldIn[index].map((messageId) => ({
            messageId,
            channelId: channel.id,
          })),
          setAt: now,
          lastSeenAt: now,
        };
      });
      withPart(before, part, told, asker);
      return async () => {
        await updateLook(guild.id, subject.id, (current) => {
          assertMayChange(current, part, asker);
          assertStillPosted(sourcesOf(told));
          assertStillHolds(current, { blocked: before.blocked, since });
          return {
            ...withPart(current, part, told, asker),
            blocked: current.blocked.filter((idea) => idea !== broughtBack),
          };
        });
        return {
          member: subject.displayName,
          part,
          look: texts.join("; ") || null,
          note: "Kept. A small line saying so goes under your reply by itself, so don't repeat it.",
        };
      };
    },
  );
}

type Control = (
  look: PersonLook,
  asker: LookAsker,
  trait: () => LookTrait,
) => PersonLook;

function onlySubject({ isSubject }: LookAsker): void {
  if (!isSubject) throw new ActionError(403, "only they can do that");
}

function subjectOrModerator({ isSubject, isModerator }: LookAsker): void {
  if (!isSubject && !isModerator) {
    throw new ActionError(403, "only they or a moderator can do that");
  }
}

/** What can be done to a look besides telling it, and by whom. */
const CONTROLS: Record<string, Control> = {
  strike: (look, asker, trait) => {
    subjectOrModerator(asker);
    return withoutStruck(look, trait());
  },
  release: (look, asker) => {
    onlySubject(asker);
    const traits = look.traits.map((trait) => ({ ...trait, held: false }));
    return { ...look, traits };
  },
  lock: (look, asker) => {
    onlySubject(asker);
    return { ...look, locked: true };
  },
  unlock: (look, asker) => {
    onlySubject(asker);
    return { ...look, locked: false };
  },
  clear: (look, asker) => {
    subjectOrModerator(asker);
    return erased(look, look.off);
  },
  turn_off: (look, asker) => {
    subjectOrModerator(asker);
    return erased(look, look.off ?? "subject");
  },
  turn_on: (look, asker) => {
    if (look.off === "minor" && !asker.isModerator) {
      throw new ActionError(403, "only a moderator can turn that back on");
    }
    if (look.off !== "minor") onlySubject(asker);
    return { ...look, off: null };
  },
  remove_photo: (look, asker) => {
    subjectOrModerator(asker);
    if (!look.photo) throw new ActionError(404, "there is no photo");
    return { ...look, photo: null };
  },
  under_18: (look, asker) => {
    onlySubject(asker);
    return erased(look, "minor");
  },
};

const ERASING = new Set(["clear", "turn_off", "under_18"]);

async function nameOf(guild: Guild, userId: string | null): Promise<string> {
  const member = userId ? await fetchMember(guild, userId) : null;
  return member?.displayName ?? "someone who left";
}

async function setBy(guild: Guild, trait: LookTrait): Promise<string> {
  if (trait.origin === "lore") return "the server's lore";
  if (trait.origin === "lupos") {
    return trait.invented ? "you made it up" : "you noticed it in chat";
  }
  return nameOf(guild, trait.by);
}

/** Somebody's look as it stands. The photo is named only to its subject. */
async function viewLook(client: Client, body: ActionBody) {
  const { guild, requester } = await resolveLookReader(client, body);
  const subject = await subjectOf(guild, body.userId);
  const look = await readLook(guild.id, subject.id);
  const now = Date.now();
  const traits = look.traits.filter(
    (trait) => strengthOf(trait, now) !== "gone",
  );
  return {
    member: subject.displayName,
    look: await Promise.all(
      traits.map(async (trait) => ({
        part: trait.part,
        look: trait.text,
        effect: trait.effect,
        setBy: await setBy(guild, trait),
        ...(strengthOf(trait, now) === "hinted" && { fading: true }),
      })),
    ),
    ...(look.locked && { locked: true }),
    ...(look.off && { switchedOff: true }),
    ...(requester.id === subject.id && { hasPhoto: Boolean(look.photo) }),
  };
}

/** See or control somebody's look: manage_discord_look. */
export async function manageLook(
  client: Client,
  body: ActionBody,
): Promise<Record<string, unknown>> {
  const action = readText(body.action, "action", 20);
  if (action === "view") return viewLook(client, body);
  const control = Object.hasOwn(CONTROLS, action) ? CONTROLS[action] : null;
  if (!control) {
    throw new ActionError(
      400,
      `action must be one of view, ${Object.keys(CONTROLS).join(", ")}.`,
    );
  }
  const request = await resolveRequest(client, body);
  const { guild, subject, asker } = request;
  const words = typeof body.trait === "string" ? plainWords(body.trait) : "";
  return recordAttempt(
    {
      ...attemptBy(request, action),
      ...(action === "strike" && { look: words }),
    },
    async () => {
      const apply = (look: PersonLook) =>
        control(look, asker, () => {
          if (words) return traitNamed(look, words);
          throw new ActionError(400, "Say which trait: a part, or its words.");
        });
      apply(await readLook(guild.id, subject.id));
      return async () => {
        await updateLook(guild.id, subject.id, apply);
        if (ERASING.has(action)) await forgetTracesOf(guild.id, subject.id);
        return {
          member: subject.displayName,
          done: action,
          note: "Done. A small line saying so goes under your reply by itself.",
        };
      };
    },
  );
}
