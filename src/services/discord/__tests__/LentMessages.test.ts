import { Collection } from "discord.js";
import type { Message } from "discord.js";

// Without the MessageContent intent a message Discord withheld is blank:
// no content, attachments or embeds.
vi.mock("#root/wrappers/DiscordWrapper.ts", () => ({
  isMessageContentWithheld: vi.fn(
    (message: {
      content?: string;
      attachments?: { size: number };
      embeds?: unknown[];
    }) =>
      !message.content && !message.attachments?.size && !message.embeds?.length,
  ),
}));

const {
  LEND_TTL_MS,
  SHOWN_ASK_WINDOW_MS,
  applyLends,
  clearLends,
  findAnsweredAsk,
  forgetLend,
  forgetLendIfEdited,
  lendMessage,
  withLentContent,
} = await import("../LentMessages.ts");
const { visibleWords } = await import("../MessageWords.ts");

const LUPOS_ID = "1198099566088699904";
const ASKER_ID = "166745313258897409";
const SHOWN_ID = "1560366489477976085";

/** Enough of a discord.js Message: own fields plus a prototype getter. */
class FakeMessage {
  id: string;
  content: string;
  attachments: Collection<string, { id: string }>;
  embeds: unknown[];
  editedTimestamp: number | null;
  constructor(
    id: string,
    {
      content = "",
      attachmentIds = [] as string[],
      embeds = [] as unknown[],
      editedTimestamp = null as number | null,
    } = {},
  ) {
    this.id = id;
    this.content = content;
    this.attachments = new Collection(
      attachmentIds.map((attachmentId) => [attachmentId, { id: attachmentId }]),
    );
    this.embeds = embeds;
    this.editedTimestamp = editedTimestamp;
  }
  get cleanContent() {
    return this.content.toUpperCase();
  }
}

const asMessage = (fake: FakeMessage) => fake as unknown as Message;
const blank = (id = SHOWN_ID) => asMessage(new FakeMessage(id));
const shown = (id = SHOWN_ID, editedTimestamp: number | null = null) =>
  asMessage(
    new FakeMessage(id, {
      content: "I beat chatter in-game and posted clip",
      attachmentIds: ["clip"],
      embeds: [{ title: "clip" }],
      editedTimestamp,
    }),
  );

beforeEach(() => {
  clearLends();
});

describe("withLentContent", () => {
  it("hands out a readable copy and leaves Discord's blank one alone", () => {
    expect(lendMessage(shown())).toBe(true);
    const discordCopy = blank();
    const read = withLentContent(discordCopy);
    expect(read).not.toBe(discordCopy);
    expect(read.content).toBe("I beat chatter in-game and posted clip");
    expect([...read.attachments.keys()]).toEqual(["clip"]);
    expect(read.embeds).toEqual([{ title: "clip" }]);
    // Getters still work, against the copy.
    expect(read.cleanContent).toBe("I BEAT CHATTER IN-GAME AND POSTED CLIP");
    expect(read).toBeInstanceOf(FakeMessage);
    // discord.js's cached object keeps what Discord sent.
    expect(discordCopy.content).toBe("");
    expect(discordCopy.attachments.size).toBe(0);
  });

  it("returns the message itself when Discord sent its content, or nobody showed it", () => {
    lendMessage(shown());
    const visible = asMessage(new FakeMessage(SHOWN_ID, { content: "hi" }));
    expect(withLentContent(visible)).toBe(visible);
    const other = blank("1560366890654892123");
    expect(withLentContent(other)).toBe(other);
    expect(withLentContent(null)).toBeNull();
    expect(withLentContent(undefined)).toBeUndefined();
  });

  it("refuses to lend a message with nothing in it", () => {
    expect(lendMessage(blank())).toBe(false);
    const discordCopy = blank();
    expect(withLentContent(discordCopy)).toBe(discordCopy);
  });

  it("forgets a lend a day after it was shown", () => {
    lendMessage(shown(), 0);
    expect(withLentContent(blank(), LEND_TTL_MS).content).not.toBe("");
    const discordCopy = blank();
    expect(withLentContent(discordCopy, LEND_TTL_MS + 1)).toBe(discordCopy);
  });

  it("keeps the 500 newest lends", () => {
    for (let index = 0; index <= 500; index++) {
      lendMessage(shown(String(index)));
    }
    const oldest = blank("0");
    expect(withLentContent(oldest)).toBe(oldest);
    expect(withLentContent(blank("1")).content).not.toBe("");
    expect(withLentContent(blank("500")).content).not.toBe("");
  });
});

describe("forgetting a lend", () => {
  it("drops it when the message is edited after it was shown", () => {
    lendMessage(shown(SHOWN_ID, 1000));
    forgetLendIfEdited(SHOWN_ID, 1000);
    expect(withLentContent(blank()).content).not.toBe("");
    forgetLendIfEdited(SHOWN_ID, 2000);
    const discordCopy = blank();
    expect(withLentContent(discordCopy)).toBe(discordCopy);
  });

  it("keeps it through an update nobody typed (no edit stamp)", () => {
    lendMessage(shown());
    forgetLendIfEdited(SHOWN_ID, null);
    expect(withLentContent(blank()).content).not.toBe("");
  });

  it("drops it when the message is deleted", () => {
    lendMessage(shown());
    forgetLend(SHOWN_ID);
    const discordCopy = blank();
    expect(withLentContent(discordCopy)).toBe(discordCopy);
  });
});

describe("applyLends", () => {
  it("swaps each lent message in a fetched history, keeping its place", () => {
    const before = blank("1");
    const after = blank("3");
    const history = new Collection<string, Message>([
      ["1", before],
      [SHOWN_ID, blank()],
      ["3", after],
    ]);
    lendMessage(shown());
    applyLends(history);
    expect([...history.keys()]).toEqual(["1", SHOWN_ID, "3"]);
    expect(history.get(SHOWN_ID)!.content).toBe(
      "I beat chatter in-game and posted clip",
    );
    expect(history.get("1")).toBe(before);
    expect(history.get("3")).toBe(after);
  });
});

describe("findAnsweredAsk", () => {
  const NOW = 1_800_000_000_000;
  const message = ({
    id,
    authorId,
    replyTo,
    agoMs = 60_000,
    mentionsLupos = false,
  }: {
    id: string;
    authorId: string;
    replyTo?: string;
    agoMs?: number;
    mentionsLupos?: boolean;
  }) =>
    ({
      id,
      author: { id: authorId },
      reference: replyTo ? { messageId: replyTo } : null,
      createdTimestamp: NOW - agoMs,
      mentions: {
        users: new Collection(mentionsLupos ? [[LUPOS_ID, {}]] : []),
      },
    }) as unknown as Message;
  const ask = (id = "20", agoMs = 60_000) =>
    message({
      id,
      authorId: ASKER_ID,
      replyTo: SHOWN_ID,
      agoMs,
      mentionsLupos: true,
    });
  const answer = (askId = "20") =>
    message({
      id: `9${askId}`,
      authorId: LUPOS_ID,
      replyTo: askId,
      agoMs: 30_000,
    });
  const find = (messages: Message[]) =>
    findAnsweredAsk(messages, {
      shownId: SHOWN_ID,
      askerId: ASKER_ID,
      luposId: LUPOS_ID,
      nowMs: NOW,
    });

  it("finds the asker's @Lupos reply to the shown message that he already answered", () => {
    expect(find([ask(), answer()])?.id).toBe("20");
  });

  it("leaves an ask he hasn't answered yet to the turn already running", () => {
    expect(find([ask()])).toBeNull();
  });

  it("takes the newest of several asks", () => {
    expect(
      find([ask("20", 120_000), answer("20"), ask("21", 60_000), answer("21")])
        ?.id,
    ).toBe("21");
  });

  it("ignores asks that are too old, someone else's, or don't @ him", () => {
    expect(find([ask("20", SHOWN_ASK_WINDOW_MS + 1), answer()])).toBeNull();
    expect(
      find([
        message({
          id: "20",
          authorId: "1",
          replyTo: SHOWN_ID,
          mentionsLupos: true,
        }),
        answer(),
      ]),
    ).toBeNull();
    expect(
      find([
        message({ id: "20", authorId: ASKER_ID, replyTo: SHOWN_ID }),
        answer(),
      ]),
    ).toBeNull();
    expect(
      find([
        message({
          id: "20",
          authorId: ASKER_ID,
          replyTo: "77",
          mentionsLupos: true,
        }),
        answer(),
      ]),
    ).toBeNull();
  });
});

describe("what a lend holds", () => {
  it("is dropped by an edit no event told of", () => {
    lendMessage(
      new FakeMessage("77", { content: "clean" }) as unknown as Message,
    );
    const edited = new FakeMessage("77", { editedTimestamp: 9 });
    expect(withLentContent(edited as unknown as Message).content).toBe("");
  });

  it("may be components alone, whose texts the filter then reads", () => {
    const components = [{ toJSON: () => ({ type: 10, content: "news" }) }];
    const shown = Object.assign(new FakeMessage("79"), { components });
    expect(lendMessage(shown as unknown as Message)).toBe(true);
    const blank = new FakeMessage("79") as unknown as Message;
    expect(visibleWords(withLentContent(blank))).toEqual(["news"]);
  });

  it("may be a forward alone, whose text the filter then reads", () => {
    const messageSnapshots = new Collection([["1", { content: "news" }]]);
    const shown = Object.assign(new FakeMessage("80"), { messageSnapshots });
    expect(lendMessage(shown as unknown as Message)).toBe(true);
    const blank = new FakeMessage("80") as unknown as Message;
    expect(visibleWords(withLentContent(blank))).toEqual(["news"]);
  });

  it("includes a poll", () => {
    const poll = { question: { text: "Pizza?" } };
    const shown = Object.assign(new FakeMessage("78"), { poll });
    expect(lendMessage(shown as unknown as Message)).toBe(true);
    const blank = new FakeMessage("78") as unknown as Message;
    expect(withLentContent(blank).poll).toEqual(poll);
  });
});
