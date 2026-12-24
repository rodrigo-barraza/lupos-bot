// One index that cannot be built must not keep the others from standing.

import { ensureBotIndexes, ensureMediaHashIndex } from "../DatabaseIndexes.ts";

const mongoError = (code: number) =>
  Object.assign(new Error(`mongo ${code}`), { code });

beforeEach(() => {
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
});

afterEach(() => vi.restoreAllMocks());

describe("ensureBotIndexes", () => {
  it("goes on past every index that fails", async () => {
    const built: string[] = [];
    const collection = (name: string) => ({
      createIndex: async (keys: object) => {
        if (name === "Messages" || name === "GameActivity") {
          throw mongoError(11000);
        }
        built.push(`${name}:${Object.keys(keys).join(",")}`);
      },
      aggregate: () => ({ toArray: async () => [] }),
    });
    await ensureBotIndexes({ collection } as never);
    expect(built).toContain("GuessWhoGameScore:userId,guildId");
    expect(built).toContain("ActiveStreamers:userId");
  });
});

describe("ensureMediaHashIndex", () => {
  const ensure = (createIndex: () => Promise<unknown>) =>
    ensureMediaHashIndex({ createIndex } as never);

  it("says whether the unique index stands", async () => {
    const createIndex = vi.fn(async () => "hash_1");
    expect(await ensure(createIndex)).toBe(true);
    expect(createIndex).toHaveBeenCalledWith(
      { hash: 1 },
      expect.objectContaining({ unique: true }),
    );
  });

  it.each([
    [11000, "duplicate hashes"],
    [85, "drop that index"],
    [86, "drop that index"],
  ])(
    "answers error %i with what to do, and never throws",
    async (code, advice) => {
      expect(await ensure(() => Promise.reject(mongoError(code)))).toBe(false);
      expect(console.warn).toHaveBeenCalledWith(
        expect.stringContaining(advice),
      );
    },
  );
});
