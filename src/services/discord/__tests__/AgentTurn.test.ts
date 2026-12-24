// runAgentTurn: what becomes of a request whose follow-up is deleted. The
// Prism side is a script of stream events per run; a run that is aborted
// throws as PrismService does.

vi.mock("#root/services/PrismService.ts", () => ({
  default: { postAgentInput: vi.fn() },
  conversationIdOf: (event: { conversationId?: unknown }) =>
    typeof event.conversationId === "string" ? event.conversationId : null,
}));
vi.mock("#root/services/DiscordUtilityService.ts", () => ({
  default: { getUsernameNoSpaces: () => "alice" },
}));

const { aggregateAgentEvents } =
  await import("#root/services/AgentTurnEvents.ts");
const DiscordState = (await import("../DiscordState.ts")).default;
const { runAgentTurn } = await import("../AgentTurn.ts");
const { noteMessageChanged, openSteerableTurn, resetTurnSteering } =
  await import("../TurnSteering.ts");

type AgentRun = Parameters<Parameters<typeof runAgentTurn>[0]["ask"]>[0];
type Step = Parameters<NonNullable<AgentRun["onEvent"]>>[0] | (() => void);

const CHANNEL = "600000000000000001";
const TRIGGER = "700000000000000001";
const FIRST = "700000000000000002";
const SECOND = "700000000000000003";

const START: Step = { type: "user_message", conversationId: "conv-1" };
const DONE: Step = { type: "done" };
const say = (content: string): Step => ({ type: "chunk", content });
const joins = (message: string, boundary: string): Step => ({
  type: "turn_input",
  id: `input-${message}`,
  boundary,
});
const uses = (name: string, result: object = {}): Step[] => [
  { type: "tool_execution", status: "calling", tool: { name } },
  { type: "tool_execution", status: "done", tool: { name, result } },
];
const deletes = (id: string) => () => {
  DiscordState.cancelledMessageIds.add(id);
  noteMessageChanged(CHANNEL, id);
};

/** Runs a request with two follow-ups in it, through one script per run. */
async function turnOf(...scripts: Step[][]) {
  const steering = openSteerableTurn({
    id: TRIGGER,
    channelId: CHANNEL,
    author: { id: "800000000000000001", username: "alice" },
  } as never);
  for (const id of [FIRST, SECOND]) {
    steering.folds.push({
      message: { id } as never,
      replyMode: "name",
      turn: { role: "user", name: "alice", content: `follow-up ${id}` },
      images: [`https://example.org/${id}.png`],
      posted: Promise.resolve(`input-${id}`),
      inputId: `input-${id}`,
    });
  }
  const runs: AgentRun[] = [];
  const response = await runAgentTurn({
    triggerId: TRIGGER,
    conversation: [{ role: "user", content: "the question" }],
    directive: (ids) => ({ role: "system", content: ids.join(",") }),
    steering,
    ask: async (run) => {
      runs.push(run);
      const events = [];
      for (const step of scripts[runs.length - 1]) {
        if (typeof step === "function") {
          step();
        } else {
          events.push(step);
          run.onEvent!(step);
        }
        run.signal!.throwIfAborted();
      }
      return { interrupted: false, ...aggregateAgentEvents(events) } as never;
    },
  });
  steering.delivered = true;
  // Whoever queues what is handed back passes over deleted messages.
  const handedBack = (await steering.settle())
    .map(({ message }) => message.id)
    .filter((id) => !DiscordState.isMessageCancelled(id));
  return { response, runs, steering, handedBack };
}

beforeEach(() => {
  resetTurnSteering();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  DiscordState.cancelledMessageIds.clear();
  vi.restoreAllMocks();
});

describe("runAgentTurn — a follow-up deleted while he answers", () => {
  it("is answered again without it, the ones that stand included", async () => {
    const { response, runs, handedBack } = await turnOf(
      [
        START,
        joins(FIRST, "iteration_start"),
        joins(SECOND, "iteration_start"),
        ...uses("search_web"),
        deletes(FIRST),
      ],
      [START, say("Without the first."), DONE],
    );
    expect(response.text).toBe("Without the first.");
    expect(runs).toHaveLength(2);
    expect(runs[1].messages).toEqual([
      { role: "user", content: "the question" },
      {
        role: "user",
        name: "alice",
        content: `follow-up ${SECOND}`,
        images: [`https://example.org/${SECOND}.png`],
      },
      { role: "system", content: SECOND },
    ]);
    expect(handedBack).toEqual([]);
  });

  it("starts over once, however many are deleted", async () => {
    const { response, runs, steering } = await turnOf(
      [START, joins(FIRST, "iteration_start"), deletes(FIRST)],
      [START, say("Answers the second too."), deletes(SECOND), DONE],
    );
    expect(runs).toHaveLength(2);
    expect(response.text).toBe("Answers the second too.");
    expect(steering.quoteChanged).toBe(true);
  });

  it("starts over when it was deleted just as the answer was done", async () => {
    const { response, runs } = await turnOf(
      [START, joins(FIRST, "after_tools"), say("Both."), DONE, deletes(FIRST)],
      [START, say("One."), DONE],
    );
    expect(runs).toHaveLength(2);
    expect(response.text).toBe("One.");
  });

  it("keeps an answer that was finished before he could read it", async () => {
    const { response, runs } = await turnOf([
      START,
      say("Ramen on main."),
      joins(FIRST, "turn_end"),
      deletes(FIRST),
      DONE,
    ]);
    expect(runs).toHaveLength(1);
    expect(response.text).toBe("Ramen on main.");
  });
});

describe("runAgentTurn — a follow-up deleted after he acted", () => {
  const recording = { audioRef: "minio://gen/howl.wav" };

  it("does nothing twice and leaves out what was only for it", async () => {
    const { response, runs } = await turnOf([
      START,
      ...uses("generate_image"),
      say("Your wolf."),
      joins(FIRST, "before_end"),
      ...uses("generate_audio", recording),
      say("And a howl."),
      deletes(FIRST),
      joins(SECOND, "before_end"),
      say("Sundays too."),
      { type: "done", ...recording },
    ]);
    expect(runs).toHaveLength(1);
    expect(response.text).toBe("Your wolf.\n\nSundays too.");
    expect(response.toolResults.map(({ name }) => name)).toEqual([
      "generate_image",
    ]);
    expect(response.audioRef).toBeNull();
  });

  it("posts an answer whole when it is to another follow-up as well", async () => {
    const { response } = await turnOf([
      START,
      ...uses("react_to_discord_message"),
      say("Ramen on main."),
      joins(FIRST, "before_end"),
      joins(SECOND, "before_end"),
      say("Takeout, and Sundays."),
      deletes(FIRST),
      DONE,
    ]);
    expect(response.text).toBe("Ramen on main.\n\nTakeout, and Sundays.");
  });

  it("posts the answer whole when nothing else would be left of it", async () => {
    const { response } = await turnOf([
      START,
      ...uses("react_to_discord_message"),
      joins(FIRST, "before_end"),
      say("Takeout, yes."),
      deletes(FIRST),
      DONE,
    ]);
    expect(response.text).toBe("Takeout, yes.");
  });

  it("counts a tool it does not know as acting", async () => {
    const { runs } = await turnOf([
      START,
      joins(FIRST, "iteration_start"),
      ...uses("brew_potion"),
      deletes(FIRST),
      say("Brewed."),
      DONE,
    ]);
    expect(runs).toHaveLength(1);
  });
});
