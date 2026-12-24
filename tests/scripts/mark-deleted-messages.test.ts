// The repair for deletions nothing recorded: a preview unless told to
// write, and only the listed messages of the listed channels.

import { fakeArchive } from "#root/services/__tests__/support/fakeArchive.ts";

const vault = vi.hoisted(() => ({
  fetch: vi.fn(async () => ({ MONGO_URI: "mongodb://from-vault" })),
}));
vi.mock("@rodrigo-barraza/utilities-library/vault", () => ({
  createVaultClient: () => vault,
}));

import {
  archiveAddress,
  markListedDeletions,
  parseDeletionList,
} from "#root/scripts/mark-deleted-messages.ts";

const CHANNEL = "100000000000000001";
const OTHER_CHANNEL = "100000000000000002";
const FIRST = "200000000000000001";
const SECOND = "200000000000000002";
const EARLIER = new Date(0);
const NOW = new Date("2026-06-01T12:00:00Z");

function archiveWithTwo() {
  const archive = fakeArchive();
  archive.docs("Messages").push(
    { id: FIRST, channelId: CHANNEL },
    {
      id: SECOND,
      channelId: CHANNEL,
      isDeleted: true,
      deletedAt: EARLIER,
    },
  );
  return archive;
}

const markFirstTwo = (
  archive: ReturnType<typeof fakeArchive>,
  options?: { apply?: boolean; now?: Date },
) =>
  markListedDeletions(
    archive.collection("Messages") as never,
    new Map([[CHANNEL, [FIRST, SECOND]]]),
    options,
  );

describe("parseDeletionList", () => {
  it("groups the ids by channel, each once", () => {
    const { deletions, malformedLines } = parseDeletionList(
      `${CHANNEL} ${FIRST}\r\n${OTHER_CHANNEL} ${SECOND}\n\n${CHANNEL} ${FIRST}\n${CHANNEL} ${SECOND}\n`,
    );
    expect(malformedLines).toEqual([]);
    expect(deletions).toEqual(
      new Map([
        [CHANNEL, [FIRST, SECOND]],
        [OTHER_CHANNEL, [SECOND]],
      ]),
    );
  });

  it("names the lines that are not two ids", () => {
    const { deletions, malformedLines } = parseDeletionList(
      `channelId messageId\n${CHANNEL} ${FIRST}\n${SECOND}\n${CHANNEL} ${FIRST} ${SECOND}`,
    );
    expect(malformedLines).toEqual([1, 3, 4]);
    expect(deletions.get(CHANNEL)).toEqual([FIRST]);
  });
});

describe("archiveAddress", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("asks the vault only when no address is given", async () => {
    vi.stubEnv("MONGO_URI", "mongodb://given");
    expect(await archiveAddress()).toBe("mongodb://given");
    expect(vault.fetch).not.toHaveBeenCalled();

    vi.stubEnv("MONGO_URI", "");
    expect(await archiveAddress()).toBe("mongodb://from-vault");
  });
});

describe("markListedDeletions", () => {
  it("only counts unless told to apply", async () => {
    const archive = archiveWithTwo();
    expect(await markFirstTwo(archive)).toEqual({ listed: 2, marked: 1 });
    expect(archive.docs("Messages")[0]).not.toHaveProperty("isDeleted");
  });

  it("marks what is live, keeps earlier dates, and can run again", async () => {
    const archive = archiveWithTwo();
    const options = { apply: true, now: NOW };
    expect(await markFirstTwo(archive, options)).toMatchObject({ marked: 1 });
    expect(archive.docs("Messages")).toMatchObject([
      { isDeleted: true, deletedAt: NOW },
      { isDeleted: true, deletedAt: EARLIER },
    ]);
    expect(await markFirstTwo(archive, options)).toMatchObject({ marked: 0 });
  });

  it("leaves a message alone that stands in another channel", async () => {
    const archive = archiveWithTwo();
    const { marked } = await markListedDeletions(
      archive.collection("Messages") as never,
      new Map([[OTHER_CHANNEL, [FIRST]]]),
      { apply: true },
    );
    expect(marked).toBe(0);
  });
});
