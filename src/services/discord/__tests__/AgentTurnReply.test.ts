// What becomes of the agent's answer: when nothing is posted, how the
// words are cleaned, and what the channel's session freezes.

import "./support/replyTurnScene.ts";
import {
  ALICE_ID,
  answers,
  BOB_ID,
  CHANNEL_ID,
  TRIGGER_ID,
  trigger,
  turn,
} from "./support/replyTurnScene.ts";

const PrismService = (await import("#root/services/PrismService.ts")).default;
const ChannelSessionCache = (await import("../ChannelSessionCache.ts")).default;
const DiscordState = (await import("../DiscordState.ts")).default;
const { buildAndGenerateReply } = await import("../PromptBuilder.ts");

const NOTHING = {
  generatedText: null,
  image: null,
  audioRef: null,
  videoUrl: null,
  imageUrl: null,
  imagePrompt: null,
};
const banner = {
  name: "generate_ascii_banner",
  result: {
    banner: "# hi #",
    display: { kind: "code", sourceField: "banner" },
  },
};

const reply = (extra: object = {}) =>
  buildAndGenerateReply(turn(trigger("hello"), extra));

let commit: ReturnType<typeof vi.spyOn>;
let invalidate: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  commit = vi.spyOn(ChannelSessionCache, "commit");
  invalidate = vi.spyOn(ChannelSessionCache, "invalidate");
});
afterEach(() => {
  commit.mockRestore();
  invalidate.mockRestore();
  DiscordState.cancelledMessageIds.clear();
});

describe("nothing is posted", () => {
  it("when the message was deleted before he was asked", async () => {
    DiscordState.cancelledMessageIds.add(TRIGGER_ID);
    expect(await reply()).toEqual(NOTHING);
    expect(PrismService.generateAgentResponse).not.toHaveBeenCalled();
  });

  it("when it was deleted while he answered, and that is no error", async () => {
    const aborted = Object.assign(new Error("Stopped"), {
      name: "AgentTurnAbortedError",
    });
    vi.mocked(PrismService.generateAgentResponse).mockRejectedValue(aborted);
    expect(await reply()).toEqual(NOTHING);
    expect(console.log).toHaveBeenCalledWith(
      "🗑️ [DiscordService] Stopped — reply abandoned.",
    );
    expect(console.error).not.toHaveBeenCalled();
  });

  it("when the turn fails, and that is logged", async () => {
    vi.mocked(PrismService.generateAgentResponse).mockRejectedValue(
      new Error("Prism API error: 500"),
    );
    expect(await reply()).toEqual(NOTHING);
    expect(console.error).toHaveBeenCalledOnce();
  });

  it("when a reaction was the whole answer", async () => {
    answers({ text: "[[pass]]", model: "m", provider: "p" });
    expect(await reply()).toEqual({
      ...NOTHING,
      passed: true,
      reactionOnly: true,
      spent: expect.objectContaining({ model: "m", provider: "p" }),
    });
    expect(commit).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  });
});

describe("the words", () => {
  it("lose the scaffolding, the em dashes and the pings", async () => {
    answers({
      text: `<attached-reference-images>\n\n1. a wolf\n\n</attached-reference-images>hey ${BOB_ID}> — tell @everyone`,
    });
    const { generatedText } = await reply();
    expect(generatedText).toContain(`<@${BOB_ID}>`);
    expect(generatedText).toContain("꩜everyone");
    expect(generatedText).not.toMatch(/—|attached-reference-images/);
  });

  it("carry a tool's verbatim code after them", async () => {
    answers({ text: "voilà", toolResults: [banner] });
    expect((await reply()).generatedText).toBe("voilà\n```\n# hi #\n```");
  });

  it("lose a stray pass token when he was addressed", async () => {
    answers({ text: "[[pass]] fine, hello" });
    expect((await reply()).generatedText).toBe("fine, hello");
  });

  it("come with the clip and the recording the turn made", async () => {
    const url = "https://files.example.com/clip.mp4";
    answers({
      text: "watch",
      audioRef: "minio://audio/a.mp3",
      toolResults: [{ result: { display: { kind: "video", url } } }],
    });
    expect(await reply()).toMatchObject({
      generatedText: "watch",
      videoUrl: url,
      audioRef: "minio://audio/a.mp3",
      image: null,
      imageUrl: null,
      imageRuleParentIds: [],
    });
  });
});

describe("the channel's session", () => {
  it("freezes the raw words, before they are cleaned for Discord", async () => {
    answers({
      text: "hey @everyone",
      promptCache: { expiresAt: "2026-06-15T20:00:00Z" },
    });
    expect((await reply()).generatedText).toBe("hey ꩜everyone");
    expect(commit).toHaveBeenCalledExactlyOnceWith({
      channelId: CHANNEL_ID,
      piggyback: false,
      sentConversation: [
        { role: "user", content: `<discord-message id="${TRIGGER_ID}">` },
      ],
      envelopeMessageIds: [TRIGGER_ID],
      quotedMessageIds: [],
      triggerMessageId: TRIGGER_ID,
      assistantText: "hey @everyone",
      assistantName: "Lupos",
      participantUserIds: [ALICE_ID],
      cacheExpiresAtMs: Date.parse("2026-06-15T20:00:00Z"),
    });
  });

  it("freezes a picture without words as such", async () => {
    answers({ text: undefined, images: [{ data: "aW1n" }] });
    expect(await reply()).toMatchObject({
      generatedText: "",
      image: Buffer.from("img"),
    });
    expect(commit).toHaveBeenCalledWith(
      expect.objectContaining({ assistantText: null, cacheExpiresAtMs: null }),
    );
  });

  it.each([
    ["appends code", { text: "voilà", toolResults: [banner] }],
    ["drops a pass token", { text: "[[pass]] hello" }],
    ["broke off", { text: "so I", interrupted: true }],
  ])("starts over when the post %s", async (_, outcome) => {
    answers(outcome);
    await reply();
    expect(commit).not.toHaveBeenCalled();
    expect(invalidate).toHaveBeenCalledExactlyOnceWith(CHANNEL_ID);
  });

  it("keeps the code he wrote out himself", async () => {
    answers({ text: "# hi #", toolResults: [banner] });
    await reply();
    expect(commit).toHaveBeenCalledOnce();
  });

  it("is not touched by a turn that has none", async () => {
    await reply({ session: undefined });
    answers({ text: "so I", interrupted: true });
    await reply({ session: undefined });
    expect(commit).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  });
});
