// ============================================================
// walletMongo — an in-memory Mongo for gold, holds and snapshots
// ============================================================
// Beside services/__tests__/support/fakeMongo.ts, because gold needs what
// that one leaves out: paths into arrays ($push, $pull, "held.key"), unique
// indexes from the start, transactions that take back their writes, and
// calls that are slow, or fail before or after the write.
// ============================================================

export type Document = Record<string, any>; // allow-escape: a Mongo document has no schema here

function valueAt(document: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((value, key) => {
    if (value === null || value === undefined) return undefined;
    if (Array.isArray(value) && !/^\d+$/.test(key)) {
      return value
        .map((item: Document) => item?.[key])
        .filter((item) => item !== undefined);
    }
    return (value as Document)[key];
  }, document);
}

function isOperators(value: unknown): value is Document {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length > 0 &&
    Object.keys(value).every((key) => key.startsWith("$"))
  );
}

function isEqual(value: unknown, wanted: unknown): boolean {
  if (wanted === null || wanted === undefined) return value == null;
  if (Array.isArray(value)) return value.includes(wanted);
  return value === wanted;
}

function compare(value: unknown, operand: unknown): number {
  return value == null ? NaN : Number(value) - Number(operand);
}

const OPERATORS: Record<string, (value: unknown, operand: never) => boolean> = {
  $gte: (value, operand) => compare(value, operand) >= 0,
  $gt: (value, operand) => compare(value, operand) > 0,
  $lte: (value, operand) => compare(value, operand) <= 0,
  $lt: (value, operand) => compare(value, operand) < 0,
  $ne: (value, operand) => !isEqual(value, operand),
  $in: (value, operand: unknown[]) => operand.some((o) => isEqual(value, o)),
  $exists: (value, operand) => (value !== undefined) === operand,
  $regex: (value, operand) => new RegExp(operand).test(String(value)),
  $not: (value, operand) => !meets(value, operand),
};

function meets(value: unknown, condition: unknown): boolean {
  if (!isOperators(condition)) return isEqual(value, condition);
  return Object.entries(condition).every(([operator, operand]) => {
    const test = OPERATORS[operator];
    if (!test) throw new Error(`walletMongo: unsupported ${operator}`);
    return test(value, operand as never);
  });
}

/** The one $expr in use: a text of at least so many characters. */
function isLongEnough(document: Document, { $gte: [length, least] }: Document) {
  const text = valueAt(document, length.$strLenCP.slice(1));
  return [...String(text)].length >= least;
}

function matches(document: Document, filter: Document): boolean {
  return Object.entries(filter).every(([key, condition]) => {
    if (key === "$expr") return isLongEnough(document, condition);
    return key === "$or"
      ? condition.some((branch: Document) => matches(document, branch))
      : meets(valueAt(document, key), condition);
  });
}

function push(list: unknown[] = [], value: Document) {
  const items: unknown[] = value?.$each ?? [value];
  const longer = [...list, ...structuredClone(items)];
  return value?.$slice ? longer.slice(value.$slice) : longer;
}

function applyField(
  target: Document,
  key: string,
  operator: string,
  value: Document,
) {
  switch (operator) {
    case "$set":
      target[key] = structuredClone(value);
      break;
    case "$inc":
      target[key] = (target[key] ?? 0) + value;
      break;
    case "$unset":
      delete target[key];
      break;
    case "$max":
      target[key] = Math.max(target[key] ?? -Infinity, Number(value));
      break;
    case "$push":
      target[key] = push(target[key], value);
      break;
    case "$pull":
      target[key] = (target[key] ?? []).filter(
        (item: Document) => !matches(item, value),
      );
      break;
    default:
      throw new Error(`walletMongo: unsupported update ${operator}`);
  }
}

function applyUpdate(target: Document, update: Document, inserted: boolean) {
  for (const [operator, fields] of Object.entries(update)) {
    if (operator === "$setOnInsert" && !inserted) continue;
    const applied = operator === "$setOnInsert" ? "$set" : operator;
    for (const [key, value] of Object.entries(fields as Document)) {
      applyField(target, key, applied, value);
    }
  }
}

/** `before`: the write never arrives. `after`: it does, its answer does not. */
type Fault = "before" | "after";

interface WriteOptions {
  upsert?: boolean;
  returnDocument?: "before" | "after";
  session?: WalletSession;
}

// ─── Transactions ─────────────────────────────────────────────────────

/** How the next commits end: well, or with one of these. */
const commits: (Fault | null)[] = [];

/** Makes a commit fail, once `skip` of them have not. */
export function failCommit(fault: Fault = "before", skip = 0) {
  commits.push(...Array<null>(skip).fill(null), fault);
}

/** The transaction before: Mongo makes conflicting ones wait or retry. */
let running: Promise<unknown> = Promise.resolve();

class WalletSession {
  /** Takes back what the transaction wrote, in the order it was written. */
  undo: (() => void)[] = [];

  withTransaction<Result>(
    work: (session: WalletSession) => Promise<Result>,
  ): Promise<Result> {
    const transaction = running.then(() => this.#run(work));
    running = transaction.catch(() => {});
    return transaction;
  }

  async #run<Result>(work: (session: WalletSession) => Promise<Result>) {
    this.undo = [];
    try {
      const result = await work(this);
      const fault = commits.shift();
      if (fault === "after") this.undo = [];
      if (fault) throw new Error("simulated commit failure");
      return result;
    } catch (error: unknown) {
      for (const takeBack of this.undo.reverse()) takeBack();
      throw error;
    }
  }

  async endSession() {}
}

// ─── Collections ──────────────────────────────────────────────────────

export class WalletCollection {
  documents: Document[] = [];
  /** The filters of every find and aggregate, for what a query leaves out. */
  queries: Document[] = [];
  faults: { on: string; fault: Fault; skip: number }[] = [];
  delays: { on: string; ms: number }[] = [];
  #unique: string[][];
  #nextId = 1;

  constructor(unique: string[][]) {
    this.#unique = unique;
  }

  /** Makes the next `times` calls of `method` fail, once `skip` have not. */
  fail(method: string, times = 1, fault: Fault = "before", skip = 0) {
    for (let i = 0; i < times; i++) {
      this.faults.push({ on: method, fault, skip: i === 0 ? skip : 0 });
    }
  }

  /** Makes the next `times` calls of `method` take so long. */
  delay(method: string, ms: number, times = 1) {
    for (let i = 0; i < times; i++) this.delays.push({ on: method, ms });
  }

  async #run<Result>(method: string, operation: () => Result): Promise<Result> {
    const slow = this.delays.findIndex((entry) => entry.on === method);
    if (slow >= 0) {
      const [{ ms }] = this.delays.splice(slow, 1);
      await new Promise((resolve) => setTimeout(resolve, ms));
    }
    const index = this.faults.findIndex((entry) => entry.on === method);
    if (index === -1 || this.faults[index].skip-- > 0) {
      return structuredClone(operation());
    }
    const [{ fault }] = this.faults.splice(index, 1);
    if (fault === "after") operation();
    throw new Error("simulated Mongo failure");
  }

  #insert(document: Document, session?: WalletSession) {
    const taken = this.#unique.some((keys) =>
      this.documents.some((other) =>
        keys.every((key) => other[key] === document[key]),
      ),
    );
    if (taken) throw Object.assign(new Error("E11000"), { code: 11000 });
    const inserted = { _id: this.#nextId++, ...document };
    this.documents.push(inserted);
    session?.undo.push(() => this.#remove(inserted));
  }

  #remove(document: Document) {
    this.documents.splice(this.documents.indexOf(document), 1);
  }

  #update(
    filter: Document,
    update: Document,
    { upsert, session }: WriteOptions,
  ) {
    const target = this.documents.find((document) => matches(document, filter));
    if (target) {
      const before = structuredClone(target);
      session?.undo.push(() => {
        for (const key of Object.keys(target)) delete target[key];
        Object.assign(target, before);
      });
      applyUpdate(target, update, false);
      return { before, after: target, matchedCount: 1, upsertedCount: 0 };
    }
    const missed = { before: null, after: null, matchedCount: 0 };
    if (!upsert) return { ...missed, upsertedCount: 0 };
    const inserted: Document = Object.fromEntries(
      Object.entries(filter).filter(
        ([key, value]) => !key.startsWith("$") && !isOperators(value),
      ),
    );
    applyUpdate(inserted, update, true);
    this.#insert(inserted, session);
    return { ...missed, after: inserted, upsertedCount: 1 };
  }

  #select(filter: Document) {
    return this.documents.filter((document) => matches(document, filter));
  }

  createIndex() {
    return this.#run("createIndex", () => {});
  }

  insertOne(document: Document, { session }: WriteOptions = {}) {
    return this.#run("insertOne", () =>
      this.#insert(structuredClone(document), session),
    );
  }

  findOne(filter: Document) {
    return this.#run("findOne", () => this.#select(filter)[0] ?? null);
  }

  countDocuments(filter: Document = {}) {
    return this.#run("countDocuments", () => this.#select(filter).length);
  }

  find(filter: Document = {}) {
    this.queries.push(filter);
    let order: [string, number] | null = null;
    let limit = Infinity;
    const cursor = {
      sort: (by: Record<string, number>) => {
        [order] = Object.entries(by);
        return cursor;
      },
      limit: (count: number) => {
        limit = count;
        return cursor;
      },
      toArray: () =>
        this.#run("find", () => {
          const found = this.#select(filter);
          if (order) {
            const [key, direction] = order;
            found.sort((a, b) => ((a[key] ?? 0) - (b[key] ?? 0)) * direction);
          }
          return found.slice(0, limit);
        }),
    };
    return cursor;
  }

  /** Runs the leading $match and one $sample; other stages change nothing. */
  aggregate(pipeline: Document[]) {
    const filter = pipeline[0]?.$match ?? {};
    this.queries.push(filter);
    const size = pipeline.find((stage) => stage.$sample)?.$sample.size;
    return {
      toArray: () =>
        this.#run("aggregate", () => this.#select(filter).slice(0, size)),
    };
  }

  findOneAndUpdate(
    filter: Document,
    update: Document,
    options: WriteOptions = {},
  ) {
    return this.#run("findOneAndUpdate", () => {
      const { before, after } = this.#update(filter, update, options);
      return options.returnDocument === "after" ? after : before;
    });
  }

  updateOne(filter: Document, update: Document, options: WriteOptions = {}) {
    return this.#run("updateOne", () => {
      const result = this.#update(filter, update, options);
      const { matchedCount, upsertedCount } = result;
      return { matchedCount, upsertedCount };
    });
  }

  deleteOne(filter: Document, { session }: WriteOptions = {}) {
    return this.#run("deleteOne", () => {
      const [target] = this.#select(filter);
      if (!target) return { deletedCount: 0 };
      this.#remove(target);
      session?.undo.push(() => this.documents.push(target));
      return { deletedCount: 1 };
    });
  }
}

const UNIQUE_INDEXES: Record<string, string[][]> = {
  GoldReceipts: [["_id"]],
  GuessWhoGameScore: [["userId", "guildId"]],
  ShockGameStatistics: [["userId", "guildId"]],
  GoldWallets: [["userId", "guildId"]],
  GoldActivityDaily: [["guildId", "userId", "day"]],
  GameTimeouts: [["userId", "guildId"]],
  DeathRollUserStats: [["userId", "guildId"]],
  DeathRollGameHistory: [["gameId"]],
  DeathrollActiveGames: [["gameId"]],
  DeathrollRoyaleActiveGames: [["gameId"]],
  DeathRollRoyaleHistory: [["gameId"]],
  LuposActiveHeists: [["heistId"]],
  LuposGoldDailyActions: [["guildId", "targetId", "day"]],
  LuposGoldRequesterDailyActions: [["guildId", "requesterId", "day"]],
};

const collections = new Map<string, WalletCollection>();

export function collection(name: string): WalletCollection {
  const existing = collections.get(name);
  if (existing) return existing;
  const created = new WalletCollection(UNIQUE_INDEXES[name] ?? []);
  collections.set(name, created);
  return created;
}

export function resetMongo() {
  for (const { documents, faults, delays, queries } of collections.values()) {
    documents.length = 0;
    faults.length = 0;
    delays.length = 0;
    queries.length = 0;
  }
  commits.length = 0;
  delete hello.msg;
  hello.setName = "rs0";
  running = Promise.resolve();
}

/** What Mongo says of itself: one that has transactions, until told else. */
export const hello: Document = {};

const client = {
  startSession: () => new WalletSession(),
  db: () => ({ collection, client, command: async () => hello }),
};

export const mongoServiceMock = { default: { getClient: () => client } };
