// TurnSteering (round-2 contract §4): which follow-ups fold into the
// running turn, what Prism is handed, and which folded follow-ups are
// handed back to be queued because the turn did not answer them.

vi.mock("#root/services/PrismService.ts", () => ({
  default: { postAgentInput: vi.fn() },
  conversationIdOf: (event: { conversationId?: unknown }) =>
    typeof event.conversationId === "string" ? event.conversationId : null,
}));
vi.mock("#root/services/DiscordUtilityService.ts", () => ({
  default: { getUsernameNoSpaces: () => "alice" },
}));
vi.mock("#root/services/discord/ContextAsk.ts", () => ({
  isContextAsk: vi.fn(() => false),
}));

const { Collection, MessageType } = await import("discord.js");
const PrismService = (await import("#root/services/PrismService.ts")).default;
const DiscordState = (await import("../DiscordState.ts")).default;
const {
  FOLDED_REACTION,
  buildFoldInput,
  openSteerableTurn,
  quotedMessageOf,
  pointsIntoRunningTurn,
  noteMessageChanged,
  resetTurnSteering,
  tryFoldIntoRunningTurn,
} = await import("../TurnSteering.ts");

const ALICE = "800000000000000001";
const BOB = "800000000000000002";
const LUPOS = "1198099566088699904";
const CHANNEL = "600000000000000001";
const OTHER_CHANNEL = "600000000000000002";

let nextId = 7000;

function fakeMessage({
  authorId = ALICE,
  channelId = CHANNEL,
  content = "lupos, also this",
  attachments = [] as {
    url: string;
    proxyURL?: string;
    contentType: string;
    name?: string;
    size?: number;
  }[],
  referenceId,
}: {
  authorId?: string;
  channelId?: string;
  content?: string;
  attachments?: {
    url: string;
    proxyURL?: string;
    contentType: string;
    name?: string;
    size?: number;
  }[];
  referenceId?: string;
} = {}) {
  const id = `70000000000000${nextId++}`;
  return {
    id,
    channelId,
    content,
    createdTimestamp: Date.parse("2026-09-22T20:00:00Z"),
    author: { id: authorId, username: authorId === ALICE ? "alice" : "bob" },
    member: { displayName: authorId === ALICE ? "Queen Alice" : "Bob" },
    attachments: new Collection(
      attachments.map((attachment, index) => [String(index), attachment]),
    ),
    stickers: new Collection(),
    mentions: { repliedUser: referenceId ? { id: BOB } : null },
    reference: referenceId ? { messageId: referenceId } : null,
    react: vi.fn().mockResolvedValue(undefined),
  } as never as import("discord.js").Message & {
    react: ReturnType<typeof vi.fn>;
  };
}

/** A turn for Alice in CHANNEL whose stream has named its conversation. */
function streamingTurn() {
  const trigger = fakeMessage({ content: "lupos, first question" });
  const turn = openSteerableTurn(trigger);
  turn.observe({ type: "user_message", conversationId: "conv-1" });
  return { trigger, turn };
}

beforeEach(() => {
  resetTurnSteering();
  vi.mocked(PrismService.postAgentInput).mockReset();
  vi.mocked(PrismService.postAgentInput).mockResolvedValue("input-1");
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("tryFoldIntoRunningTurn — who may fold", () => {
  it("folds the author's follow-up: posts it to the turn, reacts 👀 once, marks it taken", async () => {
    const { turn } = streamingTurn();
    const followUp = fakeMessage();
    await expect(tryFoldIntoRunningTurn(followUp, "name")).resolves.toBe(true);
    expect(PrismService.postAgentInput).toHaveBeenCalledOnce();
    const [conversationId, input, username] = vi.mocked(
      PrismService.postAgentInput,
    ).mock.calls[0];
    expect(conversationId).toBe("conv-1");
    expect(input.text).toContain(`<discord-message id="${followUp.id}"`);
    expect(username).toBe("alice");
    expect(followUp.react).toHaveBeenCalledOnce();
    expect(followUp.react).toHaveBeenCalledWith(FOLDED_REACTION);
    expect(DiscordState.wasAcceptedForReply(followUp.id)).toBe(true);
    expect(turn.folds.map((fold) => fold.inputId)).toEqual(["input-1"]);
  });

  it("never folds another author's message, or one in another channel", async () => {
    streamingTurn();
    expect(
      await tryFoldIntoRunningTurn(fakeMessage({ authorId: BOB }), "mention"),
    ).toBe(false);
    expect(
      await tryFoldIntoRunningTurn(
        fakeMessage({ channelId: OTHER_CHANNEL }),
        "mention",
      ),
    ).toBe(false);
    expect(PrismService.postAgentInput).not.toHaveBeenCalled();
  });

  it("never folds a message that reached him on the ambient path", async () => {
    streamingTurn();
    expect(await tryFoldIntoRunningTurn(fakeMessage(), "ambient")).toBe(false);
    expect(PrismService.postAgentInput).not.toHaveBeenCalled();
  });

  it("waits for the stream to name the conversation", async () => {
    openSteerableTurn(fakeMessage({ content: "lupos, first" }));
    expect(await tryFoldIntoRunningTurn(fakeMessage(), "name")).toBe(false);
    expect(PrismService.postAgentInput).not.toHaveBeenCalled();
  });

  it("never folds into a turn that has produced its reply (stream done) or was closed", async () => {
    const { turn } = streamingTurn();
    turn.observe({ type: "done" });
    expect(await tryFoldIntoRunningTurn(fakeMessage(), "name")).toBe(false);

    const second = streamingTurn();
    second.turn.close();
    expect(await tryFoldIntoRunningTurn(fakeMessage(), "name")).toBe(false);
    expect(PrismService.postAgentInput).not.toHaveBeenCalled();
  });

  it("never folds the trigger into itself", async () => {
    const { trigger } = streamingTurn();
    expect(await tryFoldIntoRunningTurn(trigger, "name")).toBe(false);
  });

  it("hands the message back when Prism refuses it (409/error): no 👀, not marked taken", async () => {
    vi.mocked(PrismService.postAgentInput).mockResolvedValue(null);
    streamingTurn();
    const followUp = fakeMessage();
    await expect(tryFoldIntoRunningTurn(followUp, "name")).resolves.toBe(false);
    expect(followUp.react).not.toHaveBeenCalled();
    expect(DiscordState.wasAcceptedForReply(followUp.id)).toBe(false);
  });

  it("hands the message back, unmarked, when it can't even be built", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    streamingTurn();
    const broken = {
      ...fakeMessage(),
      attachments: null,
      content: undefined,
      author: { id: ALICE },
    };
    Object.defineProperty(broken, "attachments", {
      get() {
        throw new Error("partial message");
      },
    });
    await expect(tryFoldIntoRunningTurn(broken as never, "name")).resolves.toBe(
      false,
    );
    expect(PrismService.postAgentInput).not.toHaveBeenCalled();
    expect(DiscordState.wasAcceptedForReply(broken.id)).toBe(false);
  });

  it("an edit of a folded follow-up never queues a reply of its own", async () => {
    streamingTurn();
    const followUp = fakeMessage();
    await tryFoldIntoRunningTurn(followUp, "mention");
    expect(
      DiscordState.isEditANewMention(followUp.id, true, false, Date.now()),
    ).toBe(false);
  });

  it("a newer turn by the same author replaces (and closes) the older one", () => {
    const { turn: older } = streamingTurn();
    const { turn: newer } = streamingTurn();
    expect(older.closed).toBe(true);
    expect(newer.closed).toBe(false);
  });
});

describe("tryFoldIntoRunningTurn — a follow-up deleted on the way", () => {
  afterEach(() => DiscordState.cancelledMessageIds.clear());

  it("never reaches the turn when it was gone before it was posted", async () => {
    streamingTurn();
    const followUp = fakeMessage();
    DiscordState.cancelledMessageIds.add(followUp.id);
    expect(await tryFoldIntoRunningTurn(followUp, "name")).toBe(true);
    expect(PrismService.postAgentInput).not.toHaveBeenCalled();
  });

  it("never reaches the turn when it went while what it quotes was fetched", async () => {
    const { turn } = streamingTurn();
    const quoted = fakeMessage({ authorId: BOB });
    const followUp = Object.assign(fakeMessage({ referenceId: quoted.id }), {
      channel: { messages: { cache: new Collection() } },
      fetchReference: async () => {
        DiscordState.cancelledMessageIds.add(followUp.id);
        return quoted;
      },
    });
    expect(await tryFoldIntoRunningTurn(followUp as never, "reply")).toBe(true);
    expect(PrismService.postAgentInput).not.toHaveBeenCalled();
    expect(turn.folds).toEqual([]);
  });

  it.each([
    ["is queued while that run has no conversation yet", undefined],
    ["joins that run once it has its conversation", "conv-2"],
  ])(
    "quotes something fetched while the turn began again: %s",
    async (_what, conversationId) => {
      const { turn } = streamingTurn();
      const quoted = fakeMessage({ authorId: BOB });
      const followUp = Object.assign(fakeMessage({ referenceId: quoted.id }), {
        channel: { messages: { cache: new Collection() } },
        fetchReference: async () => {
          turn.startOver();
          if (conversationId) {
            turn.observe({ type: "user_message", conversationId });
          }
          return quoted;
        },
      });
      expect(await tryFoldIntoRunningTurn(followUp as never, "reply")).toBe(
        !!conversationId,
      );
      expect(
        vi.mocked(PrismService.postAgentInput).mock.calls.map(([id]) => id),
      ).toEqual(conversationId ? [conversationId] : []);
    },
  );

  it("drops the run when it went while the turn was taking it", async () => {
    const { turn } = streamingTurn();
    const followUp = fakeMessage();
    vi.mocked(PrismService.postAgentInput).mockImplementation(async () => {
      DiscordState.cancelledMessageIds.add(followUp.id);
      return "input-1";
    });
    expect(await tryFoldIntoRunningTurn(followUp, "name")).toBe(true);
    expect(turn.dropped.aborted).toBe(true);
    expect(followUp.react).not.toHaveBeenCalled();
  });
});

describe("SteerableTurn.settle — folds the turn did not answer are handed back", () => {
  async function foldOne(boundary?: string) {
    const { turn } = streamingTurn();
    const followUp = fakeMessage();
    await tryFoldIntoRunningTurn(followUp, "reply");
    if (boundary) turn.observe({ type: "turn_input", id: "input-1", boundary });
    return { turn, followUp };
  }

  it("keeps a fold the delivered reply answered (applied before the last pass)", async () => {
    for (const boundary of [
      "iteration_start",
      "after_tools",
      "before_end",
      "native_steer",
    ]) {
      const { turn, followUp } = await foldOne(boundary);
      turn.conclude(false);
      expect(turn.answeredFoldTurns().map((fold) => fold.id)).toEqual([
        followUp.id,
      ]);
      turn.delivered = true;
      await expect(turn.settle()).resolves.toEqual([]);
    }
  });

  it("hands back a fold that only joined as the turn ended, or was never acknowledged", async () => {
    for (const boundary of ["turn_end", undefined]) {
      const { turn, followUp } = await foldOne(boundary);
      turn.conclude(false);
      expect(turn.answeredFoldTurns()).toEqual([]);
      turn.delivered = true;
      const unanswered = await turn.settle();
      expect(unanswered.map((fold) => fold.message.id)).toEqual([followUp.id]);
      expect(unanswered[0].replyMode).toBe("reply");
    }
  });

  it("hands back every fold when the turn failed or its reply never posted", async () => {
    const failed = await foldOne("before_end");
    failed.turn.delivered = true; // the failure line went out, but the model never replied
    expect(await failed.turn.settle()).toHaveLength(1);

    const undelivered = await foldOne("before_end");
    undelivered.turn.conclude(false); // e.g. trigger deleted before posting
    expect(await undelivered.turn.settle()).toHaveLength(1);
  });

  it("hands back only what a turn that broke off had not answered yet", async () => {
    vi.mocked(PrismService.postAgentInput)
      .mockResolvedValueOnce("input-1")
      .mockResolvedValueOnce("input-2");
    const { turn } = streamingTurn();
    const [answered, waiting] = [fakeMessage(), fakeMessage()];
    for (const [index, message] of [answered, waiting].entries()) {
      await tryFoldIntoRunningTurn(message, "name");
      turn.observe({ type: "chunk", content: "Answers what was there." });
      const id = `input-${index + 1}`;
      turn.observe({ type: "turn_input", id, boundary: "before_end" });
    }
    turn.conclude(true);
    turn.delivered = true;
    const unanswered = await turn.settle();
    expect(unanswered.map((fold) => fold.message.id)).toEqual([waiting.id]);
  });

  it("never hands back a follow-up Prism refused (it was queued on the spot)", async () => {
    vi.mocked(PrismService.postAgentInput).mockResolvedValue(null);
    const { turn } = streamingTurn();
    await tryFoldIntoRunningTurn(fakeMessage(), "name");
    await expect(turn.settle()).resolves.toEqual([]);
  });

  it("waits for a fold still being posted when the turn ends", async () => {
    let answer: (inputId: string | null) => void = () => {};
    vi.mocked(PrismService.postAgentInput).mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const { turn } = streamingTurn();
    const folding = tryFoldIntoRunningTurn(fakeMessage(), "name");
    turn.conclude(false);
    turn.delivered = true;
    const settled = turn.settle();
    answer("input-9"); // taken just as the turn sealed — never acknowledged
    expect(await folding).toBe(true);
    expect(await settled).toHaveLength(1);
  });
});

describe("buildFoldInput", () => {
  it("renders the follow-up as a <discord-message> envelope with its images", async () => {
    const message = fakeMessage({
      content: "and this one?",
      referenceId: "700000000000000001",
      attachments: [
        {
          url: "https://cdn.discordapp.com/attachments/1/2/cat.png",
          contentType: "image/png",
          size: 1048576,
        },
        {
          url: "https://cdn.discordapp.com/attachments/1/3/clip.mp4",
          proxyURL: "https://media.discordapp.net/attachments/1/3/clip.mp4",
          contentType: "video/mp4",
          name: "clip.mp4",
        },
      ],
    });
    const { text, images } = buildFoldInput(message);
    expect(images).toEqual([
      "https://cdn.discordapp.com/attachments/1/2/cat.png",
    ]);
    expect(text).toContain(`id="${message.id}"`);
    expect(text).toContain('author="Queen Alice"');
    expect(text).toContain(`author-id="${ALICE}"`);
    expect(text).toContain('<replying-to id="700000000000000001"');
    expect(text).toContain("and this one?");
    expect(text).toContain(
      'url="https://cdn.discordapp.com/attachments/1/2/cat.png"',
    );
    expect(text).toContain(
      'url="https://media.discordapp.net/attachments/1/3/clip.mp4"',
    );
  });

  it("carries what the follow-up points at when the channel cache holds it", async () => {
    const pointedAt = fakeMessage({
      authorId: BOB,
      content: "the blue one",
      attachments: [
        {
          url: "https://cdn.discordapp.com/attachments/1/9/blue.png",
          contentType: "image/png",
        },
      ],
    });
    const message = Object.assign(
      fakeMessage({
        content: `<@${LUPOS}> no, this one`,
        referenceId: pointedAt.id,
      }),
      {
        channel: {
          messages: { cache: new Collection([[pointedAt.id, pointedAt]]) },
        },
      },
    );
    const { text, images } = buildFoldInput(message);
    expect(text).toContain(`<replying-to id="${pointedAt.id}"`);
    expect(text).toContain('author="Bob"');
    expect(text).toContain("the blue one");
    expect(images).toContain(
      "https://cdn.discordapp.com/attachments/1/9/blue.png",
    );
  });

  it("sends an embedded picture or a sticker it points at to vision", async () => {
    const embedded = Object.assign(
      fakeMessage({ authorId: BOB, content: "" }),
      {
        embeds: [{ image: { url: "https://cdn.discordapp.com/e/pic.png" } }],
      },
    );
    const stickered = Object.assign(
      fakeMessage({ authorId: BOB, content: "" }),
      {
        stickers: new Collection([
          [
            "s",
            {
              name: "wolfwave",
              url: "https://media.discordapp.net/stickers/s.png",
            },
          ],
        ]),
      },
    );
    const cache = new Collection([
      [embedded.id, embedded],
      [stickered.id, stickered],
    ]);
    for (const [target, url] of [
      [embedded, "https://cdn.discordapp.com/e/pic.png"],
      [stickered, "https://media.discordapp.net/stickers/s.png"],
    ] as const) {
      const message = Object.assign(
        fakeMessage({
          content: `<@${LUPOS}> this one`,
          referenceId: target.id,
        }),
        { channel: { messages: { cache } } },
      );
      expect(buildFoldInput(message).images).toEqual([url]);
    }
  });

  it("fetches what it points at when the cache does not hold it", async () => {
    const pointedAt = fakeMessage({ authorId: BOB, content: "the red one" });
    const message = Object.assign(
      fakeMessage({ content: `<@${LUPOS}> that`, referenceId: pointedAt.id }),
      {
        channel: { messages: { cache: new Collection() } },
        fetchReference: vi.fn().mockResolvedValue(pointedAt),
      },
    );
    const { text, quotedId } = buildFoldInput(
      message,
      await quotedMessageOf(message),
    );
    expect(text).toContain("the red one");
    expect(quotedId).toBe(pointedAt.id);
  });

  it("reads a message someone showed him when Discord withheld its content", async () => {
    const { IntentsBitField } = await import("discord.js");
    const { lendMessage, clearLends } = await import("../LentMessages.ts");
    const blank = Object.assign(fakeMessage({ authorId: BOB, content: "" }), {
      embeds: [],
      client: { options: { intents: new IntentsBitField([]) } },
    });
    lendMessage(
      Object.assign(fakeMessage({ authorId: BOB, content: "shown words" }), {
        id: blank.id,
        embeds: [],
      }),
    );
    const message = Object.assign(
      fakeMessage({ content: `<@${LUPOS}> no, this`, referenceId: blank.id }),
      { channel: { messages: { cache: new Collection([[blank.id, blank]]) } } },
    );
    expect(buildFoldInput(message).text).toContain("shown words");
    clearLends();
  });

  it("reads an embed's words when it points at one", () => {
    const board = Object.assign(fakeMessage({ authorId: BOB, content: "" }), {
      embeds: [
        {
          title: "Leaderboard",
          fields: [{ name: "#1", value: "kvz" }],
        },
      ],
    });
    const message = Object.assign(
      fakeMessage({
        content: `<@${LUPOS}> who is first`,
        referenceId: board.id,
      }),
      { channel: { messages: { cache: new Collection([[board.id, board]]) } } },
    );
    const { text } = buildFoldInput(message);
    expect(text).toContain('title="Leaderboard"');
    expect(text).toContain("#1: kvz");
  });

  it("never quotes words the content gate refuses", async () => {
    const CensorService = (await import("#root/services/CensorService.ts"))
      .default;
    vi.spyOn(CensorService, "containsFlaggedWords").mockImplementation(
      (text: string) => text.includes("forbidden"),
    );
    const flagged = fakeMessage({ authorId: BOB, content: "forbidden words" });
    const message = Object.assign(
      fakeMessage({ content: `<@${LUPOS}> this`, referenceId: flagged.id }),
      {
        channel: {
          messages: { cache: new Collection([[flagged.id, flagged]]) },
        },
      },
    );
    const { text } = buildFoldInput(message);
    expect(text).toContain(`<replying-to id="${flagged.id}"`);
    expect(text).not.toContain("forbidden");
  });

  it("sends one uploaded picture to vision once", () => {
    const upload = fakeMessage({
      authorId: BOB,
      attachments: [
        {
          url: "https://cdn.discordapp.com/attachments/1/9/a.png",
          proxyURL: "https://media.discordapp.net/attachments/1/9/a.png",
          contentType: "image/png",
        },
      ],
    });
    const message = Object.assign(
      fakeMessage({ content: `<@${LUPOS}> this`, referenceId: upload.id }),
      {
        channel: { messages: { cache: new Collection([[upload.id, upload]]) } },
      },
    );
    expect(buildFoldInput(message).images).toEqual([
      "https://cdn.discordapp.com/attachments/1/9/a.png",
    ]);
  });
});

describe("a right-click ask", () => {
  it("never folds into its author's running turn", async () => {
    const { isContextAsk } =
      await import("#root/services/discord/ContextAsk.ts");
    streamingTurn();
    vi.mocked(isContextAsk).mockReturnValueOnce(true);
    expect(await tryFoldIntoRunningTurn(fakeMessage(), "mention")).toBe(false);
    expect(PrismService.postAgentInput).not.toHaveBeenCalled();
  });
});

describe("a reply during its author's running turn", () => {
  function replyUnder(
    quoted: ReturnType<typeof fakeMessage>,
    authorId = ALICE,
  ) {
    return Object.assign(
      fakeMessage({
        authorId,
        content: "no, this one",
        referenceId: quoted.id,
      }),
      {
        type: MessageType.Reply,
        channel: { messages: { cache: new Collection([[quoted.id, quoted]]) } },
      },
    );
  }

  it("points that turn at a picture it replies to, and only while it runs", () => {
    const { turn } = streamingTurn();
    const picture = fakeMessage({
      authorId: BOB,
      content: "",
      attachments: [{ url: "https://cdn/x.png", contentType: "image/png" }],
    });
    const reply = replyUnder(picture);
    expect(pointsIntoRunningTurn(reply)).toBe(true);
    expect(pointsIntoRunningTurn(fakeMessage({ content: "lol" }))).toBe(false);
    expect(pointsIntoRunningTurn(replyUnder(picture, BOB))).toBe(false);
    turn.close();
    expect(pointsIntoRunningTurn(reply)).toBe(false);
  });

  it("leaves a reply under plain chat, or not yet seen, as ordinary chat", () => {
    streamingTurn();
    const chat = fakeMessage({ authorId: BOB, content: "brb" });
    expect(pointsIntoRunningTurn(replyUnder(chat))).toBe(false);
    const unseen = Object.assign(
      fakeMessage({ content: "no, this one", referenceId: "7" }),
      { type: MessageType.Reply },
    );
    expect(pointsIntoRunningTurn(unseen)).toBe(false);
  });

  it("marks the turn stale when a folded message itself is edited", async () => {
    const { turn } = streamingTurn();
    const folded = fakeMessage({ content: "lupos, make it blue" });
    expect(await tryFoldIntoRunningTurn(folded, "mention")).toBe(true);
    noteMessageChanged(CHANNEL, folded.id);
    expect(turn.quoteChanged).toBe(true);
  });

  it("marks the turn stale when a message it quotes is edited or deleted", async () => {
    const { turn } = streamingTurn();
    const quoted = fakeMessage({ authorId: BOB, content: "the red one" });
    const message = Object.assign(
      fakeMessage({ content: "no, this one", referenceId: quoted.id }),
      {
        channel: { messages: { cache: new Collection([[quoted.id, quoted]]) } },
      },
    );
    expect(await tryFoldIntoRunningTurn(message, "reply")).toBe(true);
    noteMessageChanged(CHANNEL, "some-other-message");
    expect(turn.quoteChanged).toBe(false);
    noteMessageChanged(CHANNEL, quoted.id);
    expect(turn.quoteChanged).toBe(true);
  });
});

describe("the follow-ups he has read", () => {
  it("are those the model saw, one deleted since too", async () => {
    const { turn } = streamingTurn();
    const followUps = [fakeMessage(), fakeMessage(), fakeMessage()];
    for (const [index, followUp] of followUps.entries()) {
      vi.mocked(PrismService.postAgentInput).mockResolvedValue(`in-${index}`);
      await tryFoldIntoRunningTurn(followUp, "mention");
    }
    expect(turn.readFollowUps()).toEqual([]);
    for (const id of ["in-0", "in-1"]) {
      turn.observe({ type: "turn_input", id, boundary: "after_tools" });
    }
    DiscordState.markCancelled(followUps[1].id);
    expect(turn.readFollowUps()).toEqual(followUps.slice(0, 2));
  });
});
