/** The three stages of a heist: who may answer each, and what counts. */

import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
import type {
  ButtonInteraction,
  GuildTextBasedChannel,
  Message,
} from "discord.js";
import { replyPrivately } from "../deathroll/posting.ts";
import {
  LOCKPICK_THRESHOLD,
  RIDDLE_MAX_GUESSES,
  RIDDLE_TIME_MS,
  SNEAK_MAX_DELAY_MS,
  SNEAK_MIN_DELAY_MS,
  STAGE_IDLE_MS,
  judgeSneakClick,
  matchesRiddleAnswer,
} from "./heistMath.ts";
import { drawRiddle } from "./riddles.ts";
import { persistHeistSnapshot } from "./heistPersistence.ts";
import { playStage, stopWithMessage } from "./stage.ts";
import type { StageOutcome } from "./stage.ts";
import { stageHeader } from "./heistState.ts";
import type { HeistCrewMember, HeistState } from "./heistState.ts";

function buildStageButton(
  customId: string,
  label: string,
  style: ButtonStyle,
  emoji: string,
) {
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(customId)
        .setLabel(label)
        .setStyle(style)
        .setEmoji(emoji),
    ),
  ];
}

/** Posts a stage, pinging only the crew member on point. */
async function postStage(
  channel: GuildTextBasedChannel,
  heistId: string,
  state: HeistState,
  pointId: string,
  content: string,
  components?: ReturnType<typeof buildStageButton>,
) {
  const message = await channel.send({
    content,
    components,
    allowedMentions: { users: [pointId] },
  });
  state.currentMessageId = message.id;
  void persistHeistSnapshot(heistId, state);
  return message;
}

async function runSneakStage(
  channel: GuildTextBasedChannel,
  heistId: string,
  state: HeistState,
  stageIndex: number,
  pointId: string,
): Promise<{ success: boolean; detail: string }> {
  const customId = `heist_sneak_${heistId}`;
  const message = await postStage(
    channel,
    heistId,
    state,
    pointId,
    stageHeader(state, stageIndex) +
      `🐺 The wolf stirs in his sleep...\n` +
      `<@${pointId}>, you're on point. **Wait for his eye to close, then MOVE.** Click too early and he sees you.`,
    buildStageButton(customId, "HOLD...", ButtonStyle.Secondary, "👁️"),
  );

  let goSignalAt: number | null = null;
  const delay =
    SNEAK_MIN_DELAY_MS +
    Math.floor(Math.random() * (SNEAK_MAX_DELAY_MS - SNEAK_MIN_DELAY_MS));
  const flipTimer = setTimeout(() => {
    goSignalAt = Date.now();
    message
      .edit({
        components: buildStageButton(
          customId,
          "GO! GO! GO!",
          ButtonStyle.Success,
          "💨",
        ),
      })
      .catch(() => {});
  }, delay);

  const judge = (bi: ButtonInteraction): StageOutcome | null => {
    if (bi.user.id !== pointId) {
      void replyPrivately(
        bi,
        "🤫 You're not on point — don't blow this for the crew!",
      );
      return null;
    }
    const verdict = judgeSneakClick(Date.now(), goSignalAt ?? Infinity);
    clearTimeout(flipTimer);
    void bi.deferUpdate().catch(() => {});
    if (verdict === "too_early") {
      return {
        success: false,
        detail: "moved too early",
        note: `👁️ <@${pointId}> moved while the eye was still open — **SPOTTED!**`,
      };
    }
    return verdict === "success"
      ? {
          success: true,
          detail: "slipped past",
          note: `💨 <@${pointId}> slips past the sleeping wolf — **clean!**`,
        }
      : {
          success: false,
          detail: "froze too long",
          note: `🐺 <@${pointId}> hesitated and the moment passed — **SPOTTED!**`,
        };
  };

  return playStage({
    message,
    collector: message.createMessageComponentCollector({ time: STAGE_IDLE_MS }),
    judge,
    timeUp: {
      success: false,
      detail: "froze completely",
      note: `🐺 <@${pointId}> never moved. Frozen in fear — **SPOTTED!**`,
    },
  }).finally(() => clearTimeout(flipTimer));
}

async function runLockStage(
  channel: GuildTextBasedChannel,
  heistId: string,
  state: HeistState,
  stageIndex: number,
  pointId: string,
): Promise<{ success: boolean; detail: string }> {
  const message = await postStage(
    channel,
    heistId,
    state,
    pointId,
    stageHeader(state, stageIndex) +
      `🔓 The vault's lock glints in the dark.\n` +
      `<@${pointId}>, you're on point: pick it! Roll **${LOCKPICK_THRESHOLD} or higher** (0-100).`,
    buildStageButton(
      `heist_lock_${heistId}`,
      `Pick the lock (need ${LOCKPICK_THRESHOLD}+)`,
      ButtonStyle.Primary,
      "🔓",
    ),
  );

  const judge = (bi: ButtonInteraction): StageOutcome | null => {
    if (bi.user.id !== pointId) {
      void replyPrivately(bi, "🔓 Not your lock — hands off!");
      return null;
    }
    const roll = Math.floor(Math.random() * 101);
    void bi.deferUpdate().catch(() => {});
    return roll >= LOCKPICK_THRESHOLD
      ? {
          success: true,
          detail: `rolled ${roll}`,
          note: `🔓 <@${pointId}> rolls **${roll}** — the lock clicks open! **Clean!**`,
        }
      : {
          success: false,
          detail: `rolled ${roll}`,
          note: `🔒 <@${pointId}> rolls **${roll}** — the pick snaps in the lock. **Jammed!**`,
        };
  };

  return playStage({
    message,
    collector: message.createMessageComponentCollector({ time: STAGE_IDLE_MS }),
    judge,
    timeUp: {
      success: false,
      detail: "never tried",
      note: `🔒 <@${pointId}> stared at the lock until the moment passed. **Jammed!**`,
    },
  });
}

async function runRiddleStage(
  channel: GuildTextBasedChannel,
  heistId: string,
  state: HeistState,
  stageIndex: number,
  pointId: string,
): Promise<{ success: boolean; detail: string }> {
  const { riddle, answers } = drawRiddle();
  const crewIds = new Set(state.crew.map((m: HeistCrewMember) => m.userId));
  const expiresAtUnix = Math.floor((Date.now() + RIDDLE_TIME_MS) / 1000);
  const message = await postStage(
    channel,
    heistId,
    state,
    pointId,
    stageHeader(state, stageIndex) +
      `🧩 A voice rumbles from the sleeping wolf — he riddles even in dreams:\n` +
      `> *${riddle}*\n\n` +
      `<@${pointId}> leads, but **anyone on the crew** may answer in chat. ` +
      `${RIDDLE_MAX_GUESSES} guesses between you — expires <t:${expiresAtUnix}:R>.`,
  );

  let guesses = 0;
  const judge = (guess: Message): StageOutcome | null => {
    guesses++;
    const guessNumber = guesses;
    if (matchesRiddleAnswer(guess.content, answers)) {
      void guess.react("✅").catch(() => {});
      return {
        success: true,
        detail: `answered in ${guessNumber} guess${guessNumber !== 1 ? "es" : ""}`,
        note: `🧩 <@${guess.author.id}> answers **${answers[0]}** — the dream-wolf nods. **Clean!**`,
      };
    }
    void guess.react("❌").catch(() => {});
    if (guessNumber < RIDDLE_MAX_GUESSES) return null;
    return {
      success: false,
      detail: "out of guesses",
      note: `🧩 Out of guesses! The answer was **${answers[0]}**. The wolf growls in his sleep — **ALARM!**`,
    };
  };

  const collector = channel.createMessageCollector({
    time: RIDDLE_TIME_MS,
    filter: (m: Message) => crewIds.has(m.author.id) && !m.author.bot,
  });
  stopWithMessage(collector, message);

  return playStage({
    message,
    collector,
    judge,
    timeUp: {
      success: false,
      detail: "time expired",
      note: `🧩 Time's up! The answer was **${answers[0]}**. The wolf growls in his sleep — **ALARM!**`,
    },
  });
}

export const STAGE_RUNNERS = {
  sneak: runSneakStage,
  lock: runLockStage,
  riddle: runRiddleStage,
};
