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
  STRANGER_ID,
  SendMessages,
  ViewChannel,
  asClient,
  conversationBody,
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
  type = ChannelType.GuildText,
  botFlags = BOT_FLAGS,
}: { elsewhere?: bigint[]; type?: ChannelType; botFlags?: bigint[] } = {}) {
  const grants = {
    [REQUESTER_ID]: MEMBER_FLAGS,
    [STRANGER_ID]: MEMBER_FLAGS,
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
    grants: { ...grants, [REQUESTER_ID]: elsewhere },
    messages: [makeMessage(ELSEWHERE_ID)],
  });
  const guild = makeGuild({
    channels: [here, other],
    members: [REQUESTER_ID, STRANGER_ID, MODERATOR_ID].map((id) =>
      makeMember({ id }),
    ),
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
const pinnedIds = (scene: Scene) => [
  ...scene.here.pins.keys(),
  ...scene.other.pins.keys(),
];
const refusal = (status: number, code: number, message = "Refused") =>
  Object.assign(new Error(message), { status, code });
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
    await pin(scene, ELSEWHERE_ID, {
      ...asModerator,
      channelId: OTHER_CHANNEL_ID,
    });
    scene.here.messages.pin.mockImplementationOnce(async (id: string) => {
      expect(pinnedIds(scene)).toEqual([]);
      scene.here.pins.set(id, Date.now());
    });
    const result = await pin(scene, MESSAGE_ID);
    expect(result.body.replacedPrevious).toBe(true);
    expect(pinnedIds(scene)).toEqual([MESSAGE_ID]);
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
    vi.advanceTimersByTime(60 * 60_000);
    scene.here.pins.set(MESSAGE_ID, Date.now());
    const result = await pin(scene, SECOND_ID);
    expect(result.body.replacedPrevious).toBe(false);
    expect(scene.here.messages.unpin).not.toHaveBeenCalled();
  });

  it("goes on when the old pin's channel was deleted", async () => {
    const scene = makePinScene();
    await pin(scene, ELSEWHERE_ID, {
      ...asModerator,
      channelId: OTHER_CHANNEL_ID,
    });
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
      refusal(400, 30003, "Maximum number of pins reached"),
    );
    const result = await pin(scene, SECOND_ID, asModerator);
    expect(result.status).toBe(400);
    expect(result.body.error).toMatch(/Maximum number of pins.*back up/);
    expect(pinnedIds(scene)).toEqual([MESSAGE_ID]);
    // …and it is still known as his.
    await pin(scene, SECOND_ID, asModerator);
    expect(pinnedIds(scene)).toEqual([SECOND_ID]);
  });

  it("knows a pin as his when Discord made it and the answer was lost", async () => {
    const scene = makePinScene();
    scene.here.messages.pin.mockImplementationOnce(async (id: string) => {
      scene.here.pins.set(id, Date.now());
      throw new Error("aborted");
    });
    expect((await pin(scene, MESSAGE_ID)).status).toBe(500);
    await pin(scene, SECOND_ID);
    expect(pinnedIds(scene)).toEqual([SECOND_ID]);
  });

  it("puts nothing new up when the old pin will not come down", async () => {
    const scene = makePinScene();
    await pin(scene, MESSAGE_ID, asModerator);
    scene.here.messages.unpin.mockRejectedValueOnce(refusal(403, 50013));
    expect((await pin(scene, SECOND_ID, asModerator)).status).toBe(403);
    expect(pinnedIds(scene)).toEqual([MESSAGE_ID]);
  });

  it("does not move a pin the requester cannot see, or say where it is", async () => {
    const scene = makePinScene({ elsewhere: [] });
    await pin(scene, ELSEWHERE_ID, {
      ...asModerator,
      channelId: OTHER_CHANNEL_ID,
    });
    const result = await pin(scene, MESSAGE_ID);
    expect(result.status).toBe(403);
    expect(result.body.error).not.toMatch(/den|\d{17}/);
    expect((await unpin(scene)).status).toBe(404);
    expect(pinnedIds(scene)).toEqual([ELSEWHERE_ID]);
  });

  it("opens an archived thread to take its pin down, and archives it again", async () => {
    const scene = makePinScene({ type: ChannelType.PublicThread });
    await pin(scene, MESSAGE_ID, asModerator);
    scene.here.archived = true;
    scene.here.messages.unpin.mockImplementationOnce(async (id: string) => {
      expect(scene.here.archived).toBe(false);
      scene.here.pins.delete(id);
    });
    await pin(scene, ELSEWHERE_ID, {
      ...asModerator,
      channelId: OTHER_CHANNEL_ID,
    });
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
    await pin(scene, ELSEWHERE_ID, {
      ...asModerator,
      channelId: OTHER_CHANNEL_ID,
    });
    scene.other.grants[BOT_ID] = [ViewChannel, SendMessages];
    expect((await pin(scene, MESSAGE_ID)).status).toBe(403);
    expect(pinnedIds(scene)).toEqual([ELSEWHERE_ID]);
  });
});

describe("unpinMessage", () => {
  it("takes his pin down for whoever asked for it, without a wait", async () => {
    const scene = makePinScene();
    scene.here.pins.set(SECOND_ID, Date.now());
    await pin(scene, MESSAGE_ID);
    expect((await unpin(scene)).body).toEqual({ ok: true, unpinned: true });
    expect(pinnedIds(scene)).toEqual([SECOND_ID]);
    expect((await unpin(scene)).status).toBe(404);
  });

  it("holds everybody else to the wait", async () => {
    const scene = makePinScene();
    await pin(scene, MESSAGE_ID);
    const other = await unpin(scene, { requesterUserId: STRANGER_ID });
    expect(other.status).toBe(429);
    expect((await unpin(scene, asModerator)).status).toBe(200);
  });

  it("keeps one server's pin out of another's", async () => {
    const scene = makePinScene();
    await pin(scene, MESSAGE_ID);
    expect(fakeDb.collection("LuposPins").documents).toEqual([
      expect.objectContaining({
        _id: GUILD_ID,
        channelId: CHANNEL_ID,
        messageId: MESSAGE_ID,
        requesterUserId: REQUESTER_ID,
      }),
    ]);
  });
});
