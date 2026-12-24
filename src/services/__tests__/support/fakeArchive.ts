// An in-memory stand-in for the collections the message archive writes:
// the update operators the archive uses, and a switch that makes every
// call fail the way the driver does while Mongo cannot be reached.

import { MongoNetworkError } from "mongodb";
import { matches } from "./fakeMongo.ts";

type Doc = Record<string, unknown>;

interface Update {
  $set?: Doc;
  $setOnInsert?: Doc;
  $unset?: Doc;
}

function change(doc: Doc, update: Update): void {
  Object.assign(doc, update.$set);
  for (const field of Object.keys(update.$unset ?? {})) delete doc[field];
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
        return docs.find((doc) => matches(doc, filter)) ?? null;
      }),
      find: vi.fn((filter: Doc) => ({
        toArray: async () => {
          answer();
          return docs.filter((doc) => matches(doc, filter));
        },
      })),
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
