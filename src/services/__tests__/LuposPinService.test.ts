// ============================================================
// LuposPinService.test.ts — one pin per server, and only his own
// ============================================================

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ChannelType } from "discord.js";
import { createFakeDb } from "#root/services/__tests__/support/fakeMongo.ts";
import {
  BOT_ID,
  CHANNEL_ID,
  GUILD_ID,
  MEMBER_FLAGS,
  MESSAGE_ID,
  OTHER_CHANNEL_ID,
  PinMessages,
  REQUESTER_ID,
  SendMessages,
  ViewChannel,
  asClient,
  conversationBody,
  discordRefusal,
  makeChannel,
  makeClient,
  makeGuild,
  makeMember,
  makeMessage,
} from "#root/services/__tests__/support/fakeDiscord.ts";

const fakeDb = createFakeDb();
let isWithheld = false;
vi.mock("../MongoService.ts", () => ({ default: { getDb: () => fakeDb } }));
vi.mock("../../wrappers/DiscordWrapper.ts", () => ({
  default: {},
  isMessageContentWithheld: () => isWithheld,
}));

const { pinMessage, unpinMessage, resetPinCooldown } =
  await import("#root/services/LuposPinService.ts");
const { runAgentAction } =
  await import("#root/services/discord/AgentActionGuards.ts");
const { default: CensorService } =
  await import("#root/services/CensorService.ts");

const SECOND_ID = "400000000000000002";
const ELSEWHERE_ID = "400000000000000003";
const NOTICE_ID = "400000000000000004";
const MODERATOR_ID = "300000000000000003";
const BOT_FLAGS = [...MEMBER_FLAGS, PinMessages];

function makePinScene({
  elsewhere = MEMBER_FLAGS,
  elsewhereType = ChannelType.GuildText,
  type = ChannelType.GuildText,
  botFlags = BOT_FLAGS,
}: {
  elsewhere?: bigint[];
  elsewhereType?: ChannelType;
  type?: ChannelType;
  botFlags?: bigint[];
} = {}) {
  const grants = {
    [REQUESTER_ID]: MEMBER_FLAGS,
    [MODERATOR_ID]: BOT_FLAGS,
    [BOT_ID]: botFlags,
  };
  const here = makeChannel({
    grants,
    type,
    messages: [
      makeMessage(),
      makeMessage(SECOND_ID),
      makeMessage(NOTICE_ID, { system: true }),
    ],
  });
  const other = makeChannel({
    id: OTHER_CHANNEL_ID,
    name: "den",
    type: elsewhereType,
    grants: { ...grants, [REQUESTER_ID]: elsewhere },
    messages: [makeMessage(ELSEWHERE_ID)],
  });
  const guild = makeGuild({
    channels: [here, other],
    members: [REQUESTER_ID, MODERATOR_ID].map((id) => makeMember({ id })),
  });
  return { here, other, guild, client: makeClient([guild]) };
}
type Scene = ReturnType<typeof makePinScene>;

const pin = (scene: Scene, messageId: string, extra: object = {}) =>
  runAgentAction("pin", () =>
    pinMessage(
      asClient(scene.client),
      conversationBody({ messageId, ...extra }),
    ),
  );
const unpin = (scene: Scene, extra: object = {}) =>
  runAgentAction("unpin", () =>
    unpinMessage(asClient(scene.client), conversationBody({ ...extra })),
  );
/** The moderator's pin of the message in the other channel. */
const pinElsewhere = (scene: Scene) =>
  pin(scene, ELSEWHERE_ID, { ...asModerator, channelId: OTHER_CHANNEL_ID });
/** Discord does it, and its answer is lost. */
const loseAnswer = (scene: Scene) =>
  scene.here.messages.pin.mockImplementationOnce(async (id: string) => {
    pinAs(scene, BOT_ID, id);
    throw new Error("aborted");
  });
const pinAs = (scene: Scene, executorId: string, messageId: string) => {
  scene.here.pins.set(messageId, Date.now());
  scene.guild.pinLog.unshift({ executorId, extra: { messageId } });
};
const pinnedIds = (scene: Scene) => [
  ...scene.here.pins.keys(),
  ...scene.other.pins.keys(),
];
/** Whoever may pin for themselves does not wait. */
const asModerator = { requesterUserId: MODERATOR_ID };

beforeEach(() => {
  fakeDb.reset();
  resetPinCooldown();
  isWithheld = false;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("pinMessage", () => {
  it("pins for a member who could not pin themselves", async () => {
    const scene = makePinScene();
    const result = await pin(scene, MESSAGE_ID);
    expect(result).toEqual({
      status: 200,
      body: {
        ok: true,
        messageId: MESSAGE_ID,
        url: expect.stringContaining(MESSAGE_ID),
        replacedPrevious: false,
      },
    });
    expect(scene.here.messages.pin).toHaveBeenCalledWith(
      MESSAGE_ID,
      expect.stringContaining(REQUESTER_ID),
    );
  });

  it("takes the old pin down before the new one goes up, also in another channel", async () => {
    const scene = makePinScene();
    await pinElsewhere(scene);
    scene.here.messages.pin.mockImplementationOnce(async (id: string) => {
      expect(pinnedIds(scene)).toEqual([]);
      scene.here.pins.set(id, Date.now());
    });
    const result = await pin(scene, MESSAGE_ID);
    // The old one was elsewhere, where others here may not see.
    expect(result.body.replacedPrevious).toBe(false);
    expect(pinnedIds(scene)).toEqual([MESSAGE_ID]);
    const again = await pin(scene, SECOND_ID, asModerator);
    expect(again.body.replacedPrevious).toBe(true);
  });

  it("leaves one pin when two are asked for at once", async () => {
    const scene = makePinScene();
    await Promise.all([
      pin(scene, MESSAGE_ID, asModerator),
      pin(scene, SECOND_ID, asModerator),
    ]);
    expect(pinnedIds(scene)).toEqual([SECOND_ID]);
  });

  it("never touches somebody else's pin, nor takes one for his own", async () => {
    const scene = makePinScene();
    scene.here.pins.set(SECOND_ID, Date.now());
    const taken = await pin(scene, SECOND_ID);
    expect(taken.status).toBe(409);
    await pin(scene, MESSAGE_ID);
    expect(pinnedIds(scene)).toEqual([SECOND_ID, MESSAGE_ID]);
  });

  it("leaves his old message pinned when somebody took it down and pinned it again", async () => {
    vi.useFakeTimers();
    const scene = makePinScene();
    await pin(scene, MESSAGE_ID);
    vi.advanceTimersByTime(30_000);
    scene.here.pins.set(MESSAGE_ID, Date.now());
    expect((await pin(scene, MESSAGE_ID)).status).toBe(409);
    const result = await pin(scene, SECOND_ID, asModerator);
    expect(result.body.replacedPrevious).toBe(false);
    expect(scene.here.messages.unpin).not.toHaveBeenCalled();
    expect(pinnedIds(scene)).toContain(MESSAGE_ID);
  });

  it("goes on when the old pin's channel was deleted", async () => {
    const scene = makePinScene();
    await pinElsewhere(scene);
    scene.guild.channels.cache.delete(OTHER_CHANNEL_ID);
    expect((await pin(scene, MESSAGE_ID)).body.replacedPrevious).toBe(false);
  });

  it("says so, and waits for nothing, when it is his pin already", async () => {
    const scene = makePinScene();
    await pin(scene, MESSAGE_ID);
    const again = await pin(scene, MESSAGE_ID);
    expect(again.body).toMatchObject({ ok: true, unchanged: true });
    expect(scene.here.messages.pin).toHaveBeenCalledTimes(1);
  });

  it("moves once in 10 minutes, except for whoever may pin themselves", async () => {
    const scene = makePinScene();
    await pin(scene, MESSAGE_ID);
    const tooSoon = await pin(scene, SECOND_ID);
    expect(tooSoon.status).toBe(429);
    expect(pinnedIds(scene)).toEqual([MESSAGE_ID]);
    expect((await pin(scene, SECOND_ID, asModerator)).status).toBe(200);
    expect(pinnedIds(scene)).toEqual([SECOND_ID]);
  });

  it("puts the old pin back when Discord refuses the new one", async () => {
    const scene = makePinScene();
    await pin(scene, MESSAGE_ID, asModerator);
    scene.here.messages.pin.mockRejectedValueOnce(
      discordRefusal(400, 30003, "Maximum number of pins reached"),
    );
    const result = await pin(scene, SECOND_ID, asModerator);
    expect(result.status).toBe(400);
    expect(result.body.error).toMatch(/Maximum number of pins.*back up/);
    expect(pinnedIds(scene)).toEqual([MESSAGE_ID]);
    // …and it is still known as his.
    await pin(scene, SECOND_ID, asModerator);
    expect(pinnedIds(scene)).toEqual([SECOND_ID]);
  });

  it("puts the old pin back in its archived thread, and archives that again", async () => {
    const scene = makePinScene({ elsewhereType: ChannelType.PublicThread });
    await pinElsewhere(scene);
    scene.other.archived = true;
    scene.here.messages.pin.mockRejectedValueOnce(discordRefusal(400, 30003));
    const result = await pin(scene, MESSAGE_ID);
    expect(result.body.error).not.toMatch(/before/);
    expect(pinnedIds(scene)).toEqual([ELSEWHERE_ID]);
    expect(scene.other.archived).toBe(true);
  });

  it("does not put back a message that was edited into a slur", async () => {
    const scene = makePinScene();
    await pin(scene, MESSAGE_ID, asModerator);
    vi.spyOn(CensorService, "containsFlaggedWords").mockImplementation(
      (text: string) => text === "edited",
    );
    (await scene.here.messages.fetch(MESSAGE_ID)).content = "edited";
    scene.here.messages.pin.mockRejectedValueOnce(discordRefusal(400, 30003));
    const result = await pin(scene, SECOND_ID, asModerator);
    expect(result.body.error).toMatch(/couldn't put it back/);
    expect(pinnedIds(scene)).toEqual([]);
  });

  it("takes a pin Discord made for made, though its answer was lost", async () => {
    const scene = makePinScene();
    loseAnswer(scene);
    expect((await pin(scene, MESSAGE_ID)).status).toBe(200);
    await pin(scene, SECOND_ID, asModerator);
    expect(pinnedIds(scene)).toEqual([SECOND_ID]);
  });

  it("finds his pin later, and counts the wait, when nothing could be learnt", async () => {
    const scene = makePinScene();
    loseAnswer(scene);
    scene.here.messages.fetchPins.mockRejectedValueOnce(new Error("aborted"));
    expect((await pin(scene, MESSAGE_ID)).status).toBe(502);
    expect((await pin(scene, SECOND_ID)).status).toBe(429);
    await pin(scene, SECOND_ID, asModerator);
    expect(pinnedIds(scene)).toEqual([SECOND_ID]);
  });

  it("leaves a pin alone that somebody made again before he learnt his own time", async () => {
    const scene = makePinScene();
    scene.here.messages.fetchPins.mockRejectedValueOnce(new Error("aborted"));
    await pin(scene, MESSAGE_ID, asModerator);
    pinAs(scene, MODERATOR_ID, MESSAGE_ID);
    expect((await pin(scene, MESSAGE_ID, asModerator)).status).toBe(409);
    await pin(scene, SECOND_ID, asModerator);
    expect(pinnedIds(scene)).toEqual([MESSAGE_ID, SECOND_ID]);
  });

  it("moves nothing while he can't tell whose pin it is", async () => {
    const scene = makePinScene();
    scene.here.messages.fetchPins.mockRejectedValueOnce(new Error("aborted"));
    await pin(scene, MESSAGE_ID, asModerator);
    const { fetchAuditLogs } = scene.guild;
    fetchAuditLogs.mockRejectedValueOnce(discordRefusal(403, 50013));
    const refused = await pin(scene, SECOND_ID, asModerator);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain(MESSAGE_ID);
    // …nor when the log has no entry for it.
    fetchAuditLogs.mockResolvedValueOnce({ entries: [] });
    expect((await pin(scene, SECOND_ID, asModerator)).status).toBe(409);
    expect(pinnedIds(scene)).toEqual([MESSAGE_ID]);
    await pin(scene, SECOND_ID, asModerator);
    expect(pinnedIds(scene)).toEqual([SECOND_ID]);
  });

  it("says nothing of a pin in another channel that would not go back up", async () => {
    const refusal = discordRefusal(400, 30003, "Maximum number of pins");
    const none = makePinScene();
    none.here.messages.pin.mockRejectedValueOnce(refusal);
    const expected = await pin(none, MESSAGE_ID);

    fakeDb.reset();
    const lost = makePinScene();
    await pinElsewhere(lost);
    lost.here.messages.pin.mockRejectedValueOnce(refusal);
    lost.other.messages.pin.mockRejectedValueOnce(discordRefusal(403, 50013));
    expect(await pin(lost, MESSAGE_ID)).toEqual(expected);

    fakeDb.reset();
    const unsure = makePinScene();
    await pinElsewhere(unsure);
    unsure.here.messages.pin.mockRejectedValueOnce(refusal);
    unsure.other.messages.pin.mockRejectedValueOnce(new Error("aborted"));
    const result = await pin(unsure, MESSAGE_ID);
    expect(result.status).toBe(502);
    expect(result.body.error).not.toMatch(/before is|had before/);
  });

  it("claims no pin Discord refused him, once somebody else makes it", async () => {
    const scene = makePinScene();
    scene.here.messages.pin.mockRejectedValueOnce(discordRefusal(400, 30003));
    expect((await pin(scene, MESSAGE_ID)).status).toBe(400);
    expect(fakeDb.collection("LuposPins").documents).toEqual([
      { _id: GUILD_ID, pins: [] },
    ]);
  });

  it("counts the wait when Discord does not say whether the old pin is back", async () => {
    const scene = makePinScene();
    await pin(scene, MESSAGE_ID, asModerator);
    scene.here.messages.pin.mockRejectedValueOnce(discordRefusal(400, 30003));
    loseAnswer(scene);
    const { fetchPins } = scene.here.messages;
    const list = fetchPins.getMockImplementation()!;
    fetchPins
      .mockImplementationOnce(list)
      .mockRejectedValueOnce(new Error("aborted"));
    const result = await pin(scene, SECOND_ID);
    expect(result.status).toBe(502);
    expect(result.body.error).toMatch(/didn't answer whether/);
    expect((await pin(scene, SECOND_ID)).status).toBe(429);
    await pin(scene, SECOND_ID, asModerator);
    expect(pinnedIds(scene)).toEqual([SECOND_ID]);
  });

  it("needs his pin permission in the old channel only while the pin stands", async () => {
    const scene = makePinScene();
    await pinElsewhere(scene);
    scene.other.grants[BOT_ID] = MEMBER_FLAGS;
    expect((await pin(scene, MESSAGE_ID)).status).toBe(403);
    scene.other.pins.clear();
    expect((await pin(scene, MESSAGE_ID)).status).toBe(200);
  });

  it("takes no pin down for someone who cannot read the channel's history", async () => {
    const scene = makePinScene();
    await pin(scene, MESSAGE_ID, asModerator);
    scene.here.grants[REQUESTER_ID] = [ViewChannel, SendMessages];
    expect((await unpin(scene)).status).toBe(404);
    expect(pinnedIds(scene)).toEqual([MESSAGE_ID]);
  });

  it("touches nothing when Mongo cannot take it down first", async () => {
    const scene = makePinScene();
    await pin(scene, MESSAGE_ID, asModerator);
    const pins = fakeDb.collection("LuposPins");
    vi.spyOn(pins, "updateOne").mockRejectedValueOnce(new Error("no primary"));
    expect((await pin(scene, SECOND_ID)).status).toBe(500);
    expect(pinnedIds(scene)).toEqual([MESSAGE_ID]);
    expect((await pin(scene, SECOND_ID)).status).toBe(200);
  });

  it("finds his pin under more than a page of others", async () => {
    vi.useFakeTimers();
    const scene = makePinScene();
    scene.here.messages.fetchPins.mockRejectedValueOnce(new Error("aborted"));
    await pin(scene, MESSAGE_ID);
    for (let index = 0; index < 60; index++) {
      scene.here.pins.set(`bulk${index}`, Date.now() + 1 + index);
    }
    await pin(scene, SECOND_ID, asModerator);
    expect(scene.here.pins.has(MESSAGE_ID)).toBe(false);
  });

  it("puts nothing new up when the old pin will not come down", async () => {
    const scene = makePinScene();
    await pin(scene, MESSAGE_ID, asModerator);
    scene.here.messages.unpin.mockRejectedValueOnce(discordRefusal(403, 50013));
    expect((await pin(scene, SECOND_ID, asModerator)).status).toBe(403);
    expect(pinnedIds(scene)).toEqual([MESSAGE_ID]);
  });

  it("neither moves nor mentions a pin the requester cannot see", async () => {
    const hidden = makePinScene({ elsewhere: [] });
    await pinElsewhere(hidden);
    const unseen = await unpin(hidden);
    const none = await unpin(makePinScene());
    expect(unseen).toEqual(none);
    // …nor when he lost his own way to it.
    hidden.other.grants[BOT_ID] = [];
    expect(await unpin(hidden)).toEqual(none);
    const refused = await pin(hidden, MESSAGE_ID);
    expect(refused.status).toBe(403);
    expect(refused.body.error).not.toMatch(/den|pin he|\d{17}/);
    expect(pinnedIds(hidden)).toEqual([ELSEWHERE_ID]);
  });

  it("counts a private thread as seen by its members alone", async () => {
    const scene = makePinScene({ elsewhereType: ChannelType.PrivateThread });
    await pinElsewhere(scene);
    expect((await pin(scene, MESSAGE_ID)).status).toBe(403);
    expect((await unpin(scene)).status).toBe(404);
    scene.other.members.cache.set(REQUESTER_ID, {});
    expect((await pin(scene, MESSAGE_ID)).status).toBe(200);
    expect(pinnedIds(scene)).toEqual([MESSAGE_ID]);
  });

  it("forgets a hidden pin somebody took down by hand", async () => {
    const scene = makePinScene({ elsewhere: [] });
    await pinElsewhere(scene);
    scene.other.pins.clear();
    expect((await pin(scene, MESSAGE_ID)).status).toBe(200);
  });

  it("opens an archived thread to take its pin down, and archives it again", async () => {
    const scene = makePinScene({ type: ChannelType.PublicThread });
    await pin(scene, MESSAGE_ID, asModerator);
    scene.here.archived = true;
    scene.here.messages.unpin.mockImplementationOnce(async (id: string) => {
      expect(scene.here.archived).toBe(false);
      scene.here.pins.delete(id);
    });
    await pinElsewhere(scene);
    expect(scene.here.archived).toBe(true);
    expect(pinnedIds(scene)).toEqual([ELSEWHERE_ID]);
  });

  it("refuses slurs, unreadable messages, notices and messages from elsewhere", async () => {
    const scene = makePinScene();
    expect((await pin(scene, NOTICE_ID)).status).toBe(400);
    expect((await pin(scene, ELSEWHERE_ID)).status).toBe(404);
    expect((await pin(scene, "nope")).status).toBe(400);
    isWithheld = true;
    expect((await pin(scene, MESSAGE_ID)).body.error).toMatch(/Show Lupos/);
    isWithheld = false;
    vi.spyOn(CensorService, "containsFlaggedWords").mockReturnValue(true);
    expect((await pin(scene, MESSAGE_ID)).status).toBe(400);
    expect(pinnedIds(scene)).toEqual([]);
  });

  it("refuses a voice chat, and a channel where he may not pin", async () => {
    const voice = makePinScene({ type: ChannelType.GuildVoice });
    expect((await pin(voice, MESSAGE_ID)).status).toBe(400);
    const barred = makePinScene({ botFlags: MEMBER_FLAGS });
    const result = await pin(barred, MESSAGE_ID);
    expect(result.status).toBe(403);
    expect(result.body.error).toMatch(/Pin Messages/);
  });

  it("does not take a pin he can no longer see for one taken down", async () => {
    const scene = makePinScene();
    await pinElsewhere(scene);
    scene.other.grants[BOT_ID] = [ViewChannel, SendMessages];
    expect((await pin(scene, MESSAGE_ID)).status).toBe(403);
    expect(pinnedIds(scene)).toEqual([ELSEWHERE_ID]);
  });
});

describe("unpinMessage", () => {
  it("takes down his pin alone, as the one change in 10 minutes", async () => {
    const scene = makePinScene();
    scene.here.pins.set(SECOND_ID, Date.now());
    await pin(scene, MESSAGE_ID);
    expect((await unpin(scene)).status).toBe(429);
    expect((await unpin(scene, asModerator)).body).toEqual({
      ok: true,
      unpinned: true,
    });
    expect(pinnedIds(scene)).toEqual([SECOND_ID]);
    expect((await unpin(scene, asModerator)).status).toBe(404);
  });

  it("tells nothing of a pin in another channel he cannot take down", async () => {
    const none = await unpin(makePinScene(), asModerator);
    const barred = makePinScene();
    await pinElsewhere(barred);
    barred.other.grants[BOT_ID] = MEMBER_FLAGS;
    expect(await unpin(barred, asModerator)).toEqual(none);

    fakeDb.reset();
    const unsure = makePinScene();
    unsure.other.messages.fetchPins.mockRejectedValueOnce(new Error("aborted"));
    await pinElsewhere(unsure);
    unsure.guild.fetchAuditLogs.mockResolvedValueOnce({ entries: [] });
    expect(await unpin(unsure, asModerator)).toEqual(none);
    expect(pinnedIds(unsure)).toEqual([ELSEWHERE_ID]);
  });

  it("keeps one list per server", async () => {
    const scene = makePinScene();
    await pin(scene, MESSAGE_ID);
    expect(fakeDb.collection("LuposPins").documents).toEqual([
      {
        _id: GUILD_ID,
        pins: [
          {
            channelId: CHANNEL_ID,
            messageId: MESSAGE_ID,
            requestedAt: expect.any(Date),
            pinnedAt: expect.any(Date),
          },
        ],
      },
    ]);
  });
});
