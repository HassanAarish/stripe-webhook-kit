import { describe, expect, test } from "vitest";
import {
  MemoryStore,
  MongoStore,
  RedisStore,
  fromIoredis,
  type IdempotencyStore,
  type MongoCollectionLike,
  type RedisClientLike,
  type StripeEventRecord,
} from "../src/index.js";

/** An in-memory stand-in for a MongoDB collection with a unique _id. */
function fakeCollection(): MongoCollectionLike & { docs: Map<string, StripeEventRecord> } {
  const docs = new Map<string, StripeEventRecord>();
  const matches = (doc: StripeEventRecord, filter: Record<string, unknown>) =>
    Object.entries(filter).every(([key, value]) => {
      const actual = (doc as unknown as Record<string, unknown>)[key];
      if (value && typeof value === "object" && "$lt" in value) return (actual as Date) < (value as { $lt: Date }).$lt;
      return actual === value;
    });
  return {
    docs,
    async insertOne(doc) {
      if (docs.has(doc._id)) throw Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
      docs.set(doc._id, { ...doc });
    },
    async findOneAndUpdate(filter, update) {
      const doc = docs.get((filter as { _id: string })._id);
      if (!doc || !matches(doc, filter as Record<string, unknown>)) return null;
      Object.assign(doc, (update as { $set: object }).$set);
      return doc;
    },
    async findOne(filter) {
      return docs.get((filter as { _id: string })._id) ?? null;
    },
    async updateOne(filter, update) {
      const doc = docs.get((filter as { _id: string })._id);
      if (doc) Object.assign(doc, (update as { $set: object }).$set);
    },
    async deleteOne(filter) {
      const doc = docs.get((filter as { _id: string })._id);
      if (doc && matches(doc, filter as Record<string, unknown>)) docs.delete(doc._id);
    },
  };
}

/**
 * An in-memory stand-in for a node-redis client (SET NX PX, GET, DEL with expiry). With
 * `withEval`, it also runs the store's two Lua scripts (compare-and-delete, compare-and-expire).
 */
function fakeRedis(clock: () => number, withEval = false): RedisClientLike {
  const data = new Map<string, { value: string; expires: number }>();
  const live = (key: string) => {
    const entry = data.get(key);
    if (entry && entry.expires <= clock()) data.delete(key);
    return data.get(key);
  };
  return {
    async set(key, value, options = {}) {
      if (options.NX && live(key)) return null;
      data.set(key, { value, expires: options.PX ? clock() + options.PX : Infinity });
      return "OK";
    },
    async get(key) {
      return live(key)?.value ?? null;
    },
    async del(key) {
      return data.delete(key) ? 1 : 0;
    },
    ...(withEval
      ? {
          async eval(script: string, { keys, arguments: args }: { keys: string[]; arguments: string[] }) {
            const [key] = keys as [string];
            const entry = live(key);
            if (!entry || entry.value !== args[0]) return 0;
            if (script.includes("PEXPIRE")) entry.expires = clock() + Number(args[1]);
            else data.delete(key);
            return 1;
          },
        }
      : {}),
  };
}

/** The same contract every store must follow. */
function contract(name: string, create: (clock: { now: number }) => IdempotencyStore) {
  describe(`${name} contract`, () => {
    test("claim → processing → done", async () => {
      const store = create({ now: 1_000_000 });
      expect(await store.claim("evt_1", 60_000)).toBe("claimed");
      expect(await store.claim("evt_1", 60_000)).toBe("processing");
      await store.complete("evt_1");
      expect(await store.claim("evt_1", 60_000)).toBe("done");
    });

    test("release lets the event be claimed again", async () => {
      const store = create({ now: 1_000_000 });
      await store.claim("evt_2", 60_000);
      await store.release("evt_2");
      expect(await store.claim("evt_2", 60_000)).toBe("claimed");
    });

    test("release never removes a completed event", async () => {
      const store = create({ now: 1_000_000 });
      await store.claim("evt_3", 60_000);
      await store.complete("evt_3");
      await store.release("evt_3");
      expect(await store.claim("evt_3", 60_000)).toBe("done");
    });

    test("an expired claim can be taken over", async () => {
      const clock = { now: 1_000_000 };
      const store = create(clock);
      await store.claim("evt_4", 1000);
      clock.now += 1001;
      expect(await store.claim("evt_4", 1000)).toBe("claimed");
    });

    test("release with another attempt's token keeps the claim", async () => {
      const store = create({ now: 1_000_000 });
      await store.claim("evt_5", 60_000, "attempt-a");
      await store.release("evt_5", "attempt-b");
      expect(await store.claim("evt_5", 60_000, "attempt-c")).toBe("processing");
      await store.release("evt_5", "attempt-a");
      expect(await store.claim("evt_5", 60_000, "attempt-c")).toBe("claimed");
    });

    test("a slow attempt can't remove the claim of the attempt that took over", async () => {
      const clock = { now: 1_000_000 };
      const store = create(clock);
      await store.claim("evt_6", 1000, "slow");
      clock.now += 1001;
      expect(await store.claim("evt_6", 1000, "retry")).toBe("claimed");
      await store.release("evt_6", "slow"); // the slow attempt fails afterwards
      expect(await store.claim("evt_6", 1000, "third")).toBe("processing");
    });

    test("renew extends only the owner's claim", async () => {
      const clock = { now: 1_000_000 };
      const store = create(clock);
      await store.claim("evt_7", 1000, "owner");
      clock.now += 800;
      expect(await store.renew!("evt_7", 1000, "owner")).toBe(true);
      clock.now += 800; // past the first lease, inside the renewed one
      expect(await store.claim("evt_7", 1000, "other")).toBe("processing");
      expect(await store.renew!("evt_7", 1000, "other")).toBe(false);
    });

    test("renew fails once the claim is completed", async () => {
      const store = create({ now: 1_000_000 });
      await store.claim("evt_8", 1000, "owner");
      await store.complete("evt_8", "owner");
      expect(await store.renew!("evt_8", 1000, "owner")).toBe(false);
      expect(await store.claim("evt_8", 1000, "other")).toBe("done");
    });
  });
}

contract("MemoryStore", (clock) => new MemoryStore({ now: () => clock.now }));
contract("MongoStore", (clock) => new MongoStore(fakeCollection(), { now: () => new Date(clock.now) }));
contract("RedisStore", (clock) => new RedisStore(fakeRedis(() => clock.now)));
contract("RedisStore with eval", (clock) => new RedisStore(fakeRedis(() => clock.now, true)));

describe("store details", () => {
  test("MongoStore rethrows errors other than duplicate key", async () => {
    const collection = fakeCollection();
    collection.insertOne = async () => {
      throw new Error("connection lost");
    };
    await expect(new MongoStore(collection).claim("evt", 1000)).rejects.toThrow("connection lost");
  });

  test("MongoStore records when an event was processed", async () => {
    const collection = fakeCollection();
    const store = new MongoStore(collection, { now: () => new Date("2026-12-02T10:00:00Z") });
    await store.claim("evt", 1000);
    await store.complete("evt");
    expect(collection.docs.get("evt")).toMatchObject({ status: "done", processedAt: new Date("2026-12-02T10:00:00Z") });
  });

  test("MongoStore documents fit the two TTL indexes from the README", async () => {
    // What MongoDB's TTL monitor would delete with the documented indexes:
    // { processedAt: 1 } after 30 days, and { leaseUntil: 1 } after 1 day for "processing" documents.
    const DAY = 24 * 60 * 60 * 1000;
    const expired = (doc: StripeEventRecord, now: number) =>
      (doc.processedAt !== undefined && doc.processedAt.getTime() + 30 * DAY <= now) ||
      (doc.status === "processing" && doc.leaseUntil.getTime() + DAY <= now);

    const collection = fakeCollection();
    let now = Date.parse("2026-12-02T10:00:00Z");
    const store = new MongoStore(collection, { now: () => new Date(now) });
    await store.claim("evt_abandoned", 60_000, "crashed"); // never completed nor released
    await store.claim("evt_running", 60_000, "slow");
    await store.claim("evt_done", 60_000, "ok");
    await store.complete("evt_done");

    const abandoned = collection.docs.get("evt_abandoned")!;
    expect(abandoned.processedAt).toBeUndefined();
    expect(abandoned.leaseUntil).toEqual(new Date(now + 60_000));
    expect(collection.docs.get("evt_done")).toMatchObject({ status: "done", processedAt: new Date(now) });

    now += 2 * DAY;
    expect(await store.renew("evt_running", 60_000, "slow")).toBe(true); // a claim in use keeps moving its lease
    expect(expired(abandoned, now)).toBe(true);
    expect(expired(collection.docs.get("evt_running")!, now)).toBe(false);
    expect(expired(collection.docs.get("evt_done")!, now)).toBe(false);
    now += 30 * DAY;
    expect(expired(collection.docs.get("evt_done")!, now)).toBe(true);
  });

  test("MemoryStore and RedisStore refuse a doneTtlMs that isn't a positive whole number", () => {
    const redis = fakeRedis(() => 0);
    for (const doneTtlMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new MemoryStore({ doneTtlMs })).toThrow(/doneTtlMs/);
      expect(() => new RedisStore(redis, { doneTtlMs })).toThrow(/doneTtlMs/);
    }
    expect(() => new RedisStore(redis, { prefix: 42 as unknown as string })).toThrow(/prefix/);
    expect(() => new RedisStore(redis, { prefix: "", doneTtlMs: 1 })).not.toThrow();
  });

  test("MongoStore understands older drivers' { value } results", async () => {
    const collection = fakeCollection();
    const original = collection.findOneAndUpdate.bind(collection);
    collection.findOneAndUpdate = async (...args) => ({ value: await original(...args) });
    let now = 1_000_000;
    const store = new MongoStore(collection, { now: () => new Date(now) });
    await store.claim("evt", 1000);
    expect(await store.claim("evt", 1000)).toBe("processing");
    now += 1001;
    expect(await store.claim("evt", 1000)).toBe("claimed");
  });

  test("RedisStore uses a key prefix and expires processed events", async () => {
    let now = 0;
    const redis = fakeRedis(() => now);
    const store = new RedisStore(redis, { prefix: "app:", doneTtlMs: 5000 });
    await store.claim("evt", 1000);
    await store.complete("evt");
    expect(await redis.get("app:evt")).toBe("done");
    now += 5001;
    expect(await store.claim("evt", 1000)).toBe("claimed");
  });

  test("fromIoredis translates options into ioredis arguments", async () => {
    const calls: unknown[][] = [];
    const client = fromIoredis({
      set: async (...args) => (calls.push(args), "OK"),
      get: async () => null,
      del: async () => 1,
    });
    await client.set("k", "v", { NX: true, PX: 500 });
    await client.set("k", "done", { PX: 9 });
    expect(calls).toEqual([
      ["k", "v", "PX", 500, "NX"],
      ["k", "done", "PX", 9],
    ]);
  });

  test("fromIoredis adapts eval to ioredis arguments, and leaves it out when missing", async () => {
    const calls: unknown[][] = [];
    const client = fromIoredis({
      set: async () => "OK",
      get: async () => null,
      del: async () => 1,
      eval: async (...args) => (calls.push(args), 1),
    });
    await client.eval!("SCRIPT", { keys: ["k"], arguments: ["a", "b"] });
    expect(calls).toEqual([["SCRIPT", 1, "k", "a", "b"]]);
    expect(fromIoredis({ set: async () => "OK", get: async () => null, del: async () => 1 }).eval).toBeUndefined();
  });

  test("RedisStore releases atomically through eval when the client has it", async () => {
    const redis = fakeRedis(() => 0, true);
    const scripts: string[] = [];
    const evalOriginal = redis.eval!.bind(redis);
    redis.eval = async (script, options) => (scripts.push(script), evalOriginal(script, options));
    redis.del = async () => {
      throw new Error("del must not be used when eval exists");
    };
    const store = new RedisStore(redis);
    await store.claim("evt", 1000, "owner");
    await store.release("evt", "owner");
    expect(scripts).toHaveLength(1);
    expect(await store.claim("evt", 1000, "next")).toBe("claimed");
  });
});
