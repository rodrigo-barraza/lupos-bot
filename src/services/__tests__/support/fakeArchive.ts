// An in-memory stand-in for the collections the message archive writes:
// the operators the archive uses, and a switch that makes every call fail
// the way the driver does while Mongo cannot be reached.

import { isDeepStrictEqual } from "node:util";
import { MongoNetworkError } from "mongodb";
import { matches as matchesFields } from "./fakeMongo.ts";

type Doc = Record<string, unknown>;

interface Update {
  $set?: Doc;
  $setOnInsert?: Doc;
  $unset?: Doc;
  $min?: Doc;
}

/** The object that holds the field a dotted path names, and its name. */
function fieldAt(doc: Doc, path: string): [Doc, string] {
  const [name, ...rest] = path.split(".");
  if (rest.length === 0) return [doc, name];
  doc[name] ??= {};
  return fieldAt(doc[name] as Doc, rest.join("."));
}

function change(doc: Doc, update: Update): void {
  for (const [path, value] of Object.entries(update.$set ?? {})) {
    const [holder, name] = fieldAt(doc, path);
    holder[name] = value;
  }
  for (const [path, value] of Object.entries(update.$min ?? {})) {
    const [holder, name] = fieldAt(doc, path);
    const current = holder[name] as number | undefined;
    if (current === undefined || (value as number) < current) {
      holder[name] = value;
    }
  }
  for (const path of Object.keys(update.$unset ?? {})) {
    const [holder, name] = fieldAt(doc, path);
    delete holder[name];
  }
}

/** Field conditions, and `$expr` for a document that is still the same. */
function matches(doc: Doc, filter: Doc): boolean {
  // Thousands of upserts by id each look through all documents.
  if (typeof filter.id === "string" && filter.id !== doc.id) return false;
  if (!filter.$expr) return matchesFields(doc, filter);
  const { $expr, ...fields } = filter as { $expr: { $eq: [string, Doc] } };
  return (
    isDeepStrictEqual(doc, $expr.$eq[1].$literal) && matchesFields(doc, fields)
  );
}

const valueOf = (doc: Doc, expression: unknown) =>
  typeof expression === "string" ? doc[expression.slice(1)] : expression;

function group(docs: Doc[], { _id, ...fields }: Doc): Doc[] {
  const groups = Map.groupBy(docs, (doc) => valueOf(doc, _id));
  return [...groups].map(([key, members]) => {
    const result: Doc = { _id: key };
    for (const [name, accumulator] of Object.entries(fields)) {
      const [[operator, expression]] = Object.entries(accumulator as Doc);
      const values = members.map((doc) => valueOf(doc, expression));
      if (operator === "$push") result[name] = values;
      else if (operator === "$first") result[name] = values[0];
      else result[name] = values.length;
    }
    return result;
  });
}

function sorted(docs: Doc[], keys: Doc): Doc[] {
  return [...docs].sort((left, right) => {
    for (const [name, direction] of Object.entries(keys)) {
      const [a, b] = [left[name] as number, right[name] as number];
      if (a !== b) return (a < b ? -1 : 1) * (direction as number);
    }
    return 0;
  });
}

function runPipeline(docs: Doc[], pipeline: Record<string, Doc>[]): Doc[] {
  return pipeline.reduce((input, { $match, $sort, $group }) => {
    if ($match) return input.filter((doc) => matches(doc, $match));
    return $sort ? sorted(input, $sort) : group(input, $group);
  }, docs);
}

/** A database whose collections hold plain documents. */
export function fakeArchive() {
  const collections = new Map<string, Doc[]>();
  const state = { down: false, calls: 0 };

  const answer = () => {
    state.calls++;
    if (state.down) throw new MongoNetworkError("connect ECONNREFUSED");
  };

  const docsOf = (name: string): Doc[] => {
    const docs = collections.get(name) ?? [];
    collections.set(name, docs);
    return docs;
  };

  const upsertOne = (docs: Doc[], filter: Doc, update: Update) => {
    const existing = docs.find((doc) => matches(doc, filter));
    if (existing) {
      change(existing, update);
      return { upsertedCount: 0, matchedCount: 1, modifiedCount: 1 };
    }
    const inserted = { ...filter, ...update.$setOnInsert };
    change(inserted, update);
    docs.push(inserted);
    return { upsertedCount: 1, matchedCount: 0, modifiedCount: 0 };
  };

  const collection = (name: string) => {
    const docs = docsOf(name);
    return {
      createIndex: vi.fn(async () => answer()),
      findOne: vi.fn(async (filter: Doc) => {
        answer();
        return structuredClone(
          docs.find((doc) => matches(doc, filter)) ?? null,
        );
      }),
      find: vi.fn((filter: Doc) => {
        let order: Doc = {};
        const cursor = {
          sort: (keys: Doc) => {
            order = keys;
            return cursor;
          },
          toArray: async () => {
            answer();
            const found = docs.filter((doc) => matches(doc, filter));
            return structuredClone(sorted(found, order));
          },
        };
        return cursor;
      }),
      aggregate: vi.fn((pipeline: Record<string, Doc>[]) => ({
        toArray: async () => {
          answer();
          return structuredClone(runPipeline(docs, pipeline));
        },
      })),
      replaceOne: vi.fn(async (filter: Doc, replacement: Doc) => {
        answer();
        const index = docs.findIndex((doc) => matches(doc, filter));
        if (index === -1) return { matchedCount: 0 };
        docs[index] = { _id: docs[index]._id, ...replacement };
        return { matchedCount: 1 };
      }),
      deleteOne: vi.fn(async (filter: Doc) => {
        answer();
        const index = docs.findIndex((doc) => matches(doc, filter));
        if (index !== -1) docs.splice(index, 1);
        return { deletedCount: index === -1 ? 0 : 1 };
      }),
      countDocuments: vi.fn(async (filter: Doc) => {
        answer();
        return docs.filter((doc) => matches(doc, filter)).length;
      }),
      updateOne: vi.fn(
        async (filter: Doc, update: Update, options?: { upsert?: boolean }) => {
          answer();
          if (options?.upsert) return upsertOne(docs, filter, update);
          const existing = docs.find((doc) => matches(doc, filter));
          if (existing) change(existing, update);
          return { modifiedCount: existing ? 1 : 0 };
        },
      ),
      updateMany: vi.fn(async (filter: Doc, update: Update) => {
        answer();
        const found = docs.filter((doc) => matches(doc, filter));
        for (const doc of found) change(doc, update);
        return { modifiedCount: found.length };
      }),
      bulkWrite: vi.fn(
        async (
          operations: { updateOne: { filter: Doc; update: Update } }[],
        ) => {
          answer();
          let upsertedCount = 0;
          for (const { updateOne } of operations) {
            const { filter, update } = updateOne;
            upsertedCount += upsertOne(docs, filter, update).upsertedCount;
          }
          const matchedCount = operations.length - upsertedCount;
          return { upsertedCount, matchedCount, modifiedCount: 0 };
        },
      ),
    };
  };

  const opened = new Map<string, ReturnType<typeof collection>>();
  const open = (name: string) => {
    const existing = opened.get(name) ?? collection(name);
    opened.set(name, existing);
    return existing;
  };

  return {
    mongo: { db: () => ({ collection: open }) } as never,
    state,
    docs: docsOf,
    collection: open,
  };
}
