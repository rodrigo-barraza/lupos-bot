import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

import ChannelSessionCache, {
  PREP_MARGIN_MS,
  fallbackCacheLifeMs,
  isSnowflakeAfter,
} from "#root/services/discord/ChannelSessionCache.ts";
import config from "#root/config.ts";
import type { ChatMessage } from "#root/services/AIService.ts";

const CHANNEL = "111222333444555666";

function turn(role: string, content: string): ChatMessage {
  return { role, content };
}

/** Commit a baseline request so a session exists. */
function commitBaseline({
  trigger = "1000",
  envelopeIds = ["998", "999", "1000"],
  assistantText = "grrr hello",
  participants = ["u1", "u2"],
  cacheExpiresAtMs,
}: {
  trigger?: string;
  envelopeIds?: string[];
  assistantText?: string | null;
  participants?: string[];
  cacheExpiresAtMs?: number | null;
} = {}) {
  ChannelSessionCache.commit({
    channelId: CHANNEL,
    piggyback: false,
    sentConversation: [
      turn("user", '<discord-message id="999">hi</discord-message>'),
    ],
    envelopeMessageIds: envelopeIds,
    triggerMessageId: trigger,
    assistantText,
    assistantName: "Lupos",
    participantUserIds: participants,
    cacheExpiresAtMs,
  });
}

const MINUTE = 60 * 1000;
const planMode = () =>
  ChannelSessionCache.planFor({
    channelId: CHANNEL,
    recentMessageIds: ["999", "1000", "1001", "1002"],
    windowSize: 2,
  }).mode;

describe("ChannelSessionCache", () => {
  beforeEach(() => {
    ChannelSessionCache.clearAll();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (config as Record<string, unknown>).PIGGYBACK_SESSIONS;
    delete (config as Record<string, unknown>).PIGGYBACK_SESSION_TTL_MS;
    delete (config as Record<string, unknown>).PIGGYBACK_SESSION_MAX_CHARS;
  });

  it("compares snowflakes numerically, not lexically", () => {
    expect(isSnowflakeAfter("1000", "999")).toBe(true);
    expect(isSnowflakeAfter("999", "1000")).toBe(false);
    expect(isSnowflakeAfter("garbage", "1000")).toBe(false);
  });

  it("rebaselines when no session exists", () => {
    const plan = ChannelSessionCache.planFor({
      channelId: CHANNEL,
      recentMessageIds: ["999", "1000", "1001"],
      windowSize: 50,
    });
    expect(plan).toEqual({ mode: "rebaseline", reason: "no session" });
  });

  it("piggybacks on a fresh session and freezes the assistant turn", () => {
    commitBaseline();
    const plan = ChannelSessionCache.planFor({
      channelId: CHANNEL,
      recentMessageIds: ["999", "1000", "1001"],
      windowSize: 2,
    });
    expect(plan.mode).toBe("piggyback");
    if (plan.mode !== "piggyback") return;
    expect(plan.session.watermarkId).toBe("1000");
    const last = plan.session.frozenConversation.at(-1);
    expect(last).toEqual({
      role: "assistant",
      name: "Lupos",
      content: "grrr hello",
    });
    // Everything already represented is excluded from the next slice.
    expect([...plan.skipIds].sort()).toEqual(["1000", "998", "999"]);
  });

  it("skips the frozen assistant turn when the agent produced no text", () => {
    commitBaseline({ assistantText: null });
    const session = ChannelSessionCache.get(CHANNEL);
    expect(
      session?.frozenConversation.some((m) => m.role === "assistant"),
    ).toBe(false);
  });

  // Prism reports, per turn, when the model that served it drops the prefix
  // (done event promptCache.expiresAt) — Claude 5 min from the last
  // request's start, Gemini's implicit cache ~10 min.
  it("lives until the served model's cache runs out, less the prep margin", () => {
    commitBaseline({ cacheExpiresAtMs: Date.now() + 5 * MINUTE });
    vi.advanceTimersByTime(5 * MINUTE - PREP_MARGIN_MS);
    expect(planMode()).toBe("piggyback");
    vi.advanceTimersByTime(1);
    const plan = ChannelSessionCache.planFor({
      channelId: CHANNEL,
      recentMessageIds: ["999", "1000", "1001"],
      windowSize: 2,
    });
    expect(plan).toEqual({
      mode: "rebaseline",
      reason: "provider cache expired",
    });
    expect(ChannelSessionCache.get(CHANNEL)).toBeUndefined();
  });

  it("follows each turn's report: a later turn on a longer-lived cache extends the session", () => {
    commitBaseline({ cacheExpiresAtMs: Date.now() + 5 * MINUTE });
    vi.advanceTimersByTime(3 * MINUTE);
    commitBaseline({
      trigger: "1001",
      cacheExpiresAtMs: Date.now() + 10 * MINUTE,
    });
    vi.advanceTimersByTime(9 * MINUTE);
    expect(planMode()).toBe("piggyback");
  });

  it("without a report (an older Prism), assumes the model type's cache life", () => {
    expect(fallbackCacheLifeMs("ANTHROPIC")).toBe(5 * MINUTE);
    expect(fallbackCacheLifeMs("GOOGLE")).toBe(10 * MINUTE);
    expect(fallbackCacheLifeMs("OPENAI")).toBe(10 * MINUTE);
    expect(fallbackCacheLifeMs("LOCAL")).toBe(60 * MINUTE);
    commitBaseline({ cacheExpiresAtMs: null });
    vi.advanceTimersByTime(fallbackCacheLifeMs() - PREP_MARGIN_MS);
    expect(planMode()).toBe("piggyback");
    vi.advanceTimersByTime(1);
    expect(planMode()).toBe("rebaseline");
  });

  it("honors a configured TTL override", () => {
    (config as Record<string, unknown>).PIGGYBACK_SESSION_TTL_MS = "1000";
    commitBaseline();
    vi.advanceTimersByTime(999);
    expect(
      ChannelSessionCache.planFor({
        channelId: CHANNEL,
        recentMessageIds: ["1000", "1001"],
        windowSize: 1,
      }).mode,
    ).toBe("piggyback");
    vi.advanceTimersByTime(2);
    expect(
      ChannelSessionCache.planFor({
        channelId: CHANNEL,
        recentMessageIds: ["1000", "1001"],
        windowSize: 1,
      }).mode,
    ).toBe("rebaseline");
  });

  it("rebaselines when the session outgrows the size budget", () => {
    (config as Record<string, unknown>).PIGGYBACK_SESSION_MAX_CHARS = "10";
    commitBaseline({
      assistantText: "a very long reply that exceeds ten chars",
    });
    const plan = ChannelSessionCache.planFor({
      channelId: CHANNEL,
      recentMessageIds: ["1000", "1001"],
      windowSize: 1,
    });
    expect(plan).toEqual({
      mode: "rebaseline",
      reason: "session over size budget",
    });
  });

  it("rebaselines when the fetch window no longer reaches the watermark", () => {
    commitBaseline({ trigger: "1000" });
    // Every fetched id is newer than the watermark — gap risk.
    const plan = ChannelSessionCache.planFor({
      channelId: CHANNEL,
      recentMessageIds: ["2001", "2002", "2003"],
      windowSize: 2,
    });
    expect(plan).toEqual({
      mode: "rebaseline",
      reason: "watermark outside fetch window",
    });
  });

  it.each(["1000", "998"])(
    "rebaselines for trigger %s, which the session is already past, and stays for the next",
    (trigger) => {
      commitBaseline({ trigger: "1000" });
      const plan = ChannelSessionCache.planFor({
        channelId: CHANNEL,
        recentMessageIds: ["997", trigger],
        windowSize: 1,
      });
      expect(plan).toEqual({
        mode: "rebaseline",
        reason: "trigger behind the session",
      });
      expect(planMode()).toBe("piggyback");
    },
  );

  it("rebaselines when the trigger asks for more history than the session holds", () => {
    commitBaseline({ envelopeIds: ["998", "999", "1000"] });
    // "recap everything" heuristic → windowSize 100 > 3 frozen + 1 new
    const plan = ChannelSessionCache.planFor({
      channelId: CHANNEL,
      recentMessageIds: ["999", "1000", "1001"],
      windowSize: 100,
    });
    expect(plan).toEqual({
      mode: "rebaseline",
      reason: "trigger wants larger window",
    });
  });

  it("merges session state on piggyback commits and replaces it on rebaseline", () => {
    commitBaseline({ participants: ["u1"] });
    ChannelSessionCache.recordBotPosts(CHANNEL, ["1500"]);

    ChannelSessionCache.commit({
      channelId: CHANNEL,
      piggyback: true,
      sentConversation: [turn("user", "next")],
      envelopeMessageIds: ["2000"],
      triggerMessageId: "2000",
      assistantText: "again",
      assistantName: "Lupos",
      participantUserIds: ["u2"],
    });
    let session = ChannelSessionCache.get(CHANNEL)!;
    expect(session.watermarkId).toBe("2000");
    expect(session.participantUserIds).toEqual(["u1", "u2"]);
    expect(session.messageIds.has("999")).toBe(true);
    expect(session.botPostedIds.has("1500")).toBe(true);
    expect(session.turns).toBe(2);

    ChannelSessionCache.commit({
      channelId: CHANNEL,
      piggyback: false,
      sentConversation: [turn("user", "fresh start")],
      envelopeMessageIds: ["3000"],
      triggerMessageId: "3000",
      assistantText: "clean",
      assistantName: "Lupos",
      participantUserIds: ["u3"],
    });
    session = ChannelSessionCache.get(CHANNEL)!;
    expect(session.participantUserIds).toEqual(["u3"]);
    expect(session.messageIds.has("999")).toBe(false);
    expect(session.botPostedIds.size).toBe(0);
    expect(session.turns).toBe(1);
  });

  it("appends frozen turns and counts them toward the size budget", () => {
    commitBaseline();
    const before = ChannelSessionCache.get(CHANNEL)!.approxChars;
    ChannelSessionCache.appendFrozenTurns(CHANNEL, [
      turn("system", '<message-annotation for="1500">img</message-annotation>'),
    ]);
    const session = ChannelSessionCache.get(CHANNEL)!;
    expect(session.frozenConversation.at(-1)?.role).toBe("system");
    expect(session.approxChars).toBeGreaterThan(before);
  });

  it("invalidates only when the edited/deleted message is in the session", () => {
    commitBaseline({ envelopeIds: ["998", "999", "1000"] });
    ChannelSessionCache.invalidateIfContains(CHANNEL, "555");
    expect(ChannelSessionCache.get(CHANNEL)).toBeDefined();
    ChannelSessionCache.invalidateIfContains(CHANNEL, "999");
    expect(ChannelSessionCache.get(CHANNEL)).toBeUndefined();
  });

  it("retires a session when a message it holds only as a quote changes, yet never skips that message", () => {
    ChannelSessionCache.commit({
      channelId: CHANNEL,
      piggyback: false,
      sentConversation: [turn("user", "hi")],
      envelopeMessageIds: ["999", "1000"],
      quotedMessageIds: ["1001"],
      triggerMessageId: "1000",
      assistantText: "ok",
      assistantName: "Lupos",
      participantUserIds: ["u1"],
    });
    const plan = ChannelSessionCache.planFor({
      channelId: CHANNEL,
      recentMessageIds: ["999", "1000", "1001"],
      windowSize: 3,
    });
    expect(plan.mode).toBe("piggyback");
    if (plan.mode === "piggyback") expect(plan.skipIds.has("1001")).toBe(false);
    ChannelSessionCache.invalidateIfContains(CHANNEL, "1001");
    expect(ChannelSessionCache.get(CHANNEL)).toBeUndefined();
  });

  it("does nothing when disabled via config", () => {
    (config as Record<string, unknown>).PIGGYBACK_SESSIONS = "false";
    commitBaseline();
    expect(ChannelSessionCache.get(CHANNEL)).toBeUndefined();
    expect(
      ChannelSessionCache.planFor({
        channelId: CHANNEL,
        recentMessageIds: ["1000"],
        windowSize: 1,
      }),
    ).toEqual({ mode: "rebaseline", reason: "disabled" });
  });
});
