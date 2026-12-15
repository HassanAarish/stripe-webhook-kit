/**
 * Integration tests against real MongoDB and Redis servers.
 * They run only when the servers are configured:
 *
 *   MONGO_URL=mongodb://127.0.0.1:27017 REDIS_URL=redis://127.0.0.1:6379/15 npm run test:integration
 *
 * CI starts both as service containers. Each run uses its own database / key prefix and cleans up.
 */
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { MongoClient, type Collection } from "mongodb";
import { createClient } from "redis";
import { Redis as IORedis } from "ioredis";
import {
  MongoStore,
  RedisStore,
  StripeWebhooks,
  fromIoredis,
  type IdempotencyStore,
  type StripeEventRecord,
} from "../src/index.js";
import { SECRET, signedEvent, stripe } from "./helpers.js";

const MONGO_URL = process.env.MONGO_URL;
const REDIS_URL = process.env.REDIS_URL;
const RUN = `swk-test-${process.pid}-${Date.now()}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Behaviour every real store must show, including under concurrency. */
function realStoreSuite(name: string, getStore: () => IdempotencyStore) {
  describe(`${name} (real server)`, () => {
    test("claim → processing → done, and release", async () => {
      const store = getStore();
      expect(await store.claim("evt_a", 60_000)).toBe("claimed");
      expect(await store.claim("evt_a", 60_000)).toBe("processing");
      await store.release("evt_a");
      expect(await store.claim("evt_a", 60_000)).toBe("claimed");
      await store.complete("evt_a");
      expect(await store.claim("evt_a", 60_000)).toBe("done");
      await store.release("evt_a"); // must not remove a completed event
      expect(await store.claim("evt_a", 60_000)).toBe("done");
    });

    test("an expired claim can be taken over", async () => {
      const store = getStore();
      expect(await store.claim("evt_b", 150)).toBe("claimed");
      await sleep(300);
      expect(await store.claim("evt_b", 150)).toBe("claimed");
    });

    test("release and renew only act on the owner's claim", async () => {
      const store = getStore();
      expect(await store.claim("evt_owner", 200, "slow")).toBe("claimed");
      await sleep(350);
      expect(await store.claim("evt_owner", 60_000, "retry")).toBe("claimed"); // took over the expired claim
      expect(await store.renew!("evt_owner", 60_000, "slow")).toBe(false);
      await store.release("evt_owner", "slow"); // the slow attempt fails afterwards
      expect(await store.claim("evt_owner", 60_000, "third")).toBe("processing");
      expect(await store.renew!("evt_owner", 60_000, "retry")).toBe(true);
      await store.release("evt_owner", "retry");
      expect(await store.claim("evt_owner", 60_000, "third")).toBe("claimed");
    });

    test("renew keeps a claim past its first lease", async () => {
      const store = getStore();
      expect(await store.claim("evt_renew", 300, "owner")).toBe("claimed");
      await sleep(150);
      expect(await store.renew!("evt_renew", 300, "owner")).toBe(true);
      await sleep(250); // past the first lease, inside the renewed one
      expect(await store.claim("evt_renew", 300, "other")).toBe("processing");
    });

    test("20 simultaneous claims of one event: exactly one wins", async () => {
      const store = getStore();
      const results = await Promise.all(Array.from({ length: 20 }, () => store.claim("evt_c", 60_000)));
      expect(results.filter((r) => r === "claimed")).toHaveLength(1);
      expect(results.filter((r) => r === "processing")).toHaveLength(19);
    });

    test("end to end: 10 simultaneous deliveries of one event run the handler once", async () => {
      let calls = 0;
      const webhooks = new StripeWebhooks({ stripe, secret: SECRET, store: getStore() }).on("invoice.paid", async () => {
        calls += 1;
        await sleep(50);
      });
      const delivery = signedEvent("invoice.paid", { id: `evt_e2e_${RUN}` });
      const statuses = (await Promise.all(Array.from({ length: 10 }, () => webhooks.handle(delivery)))).map((r) => r.status);
      expect(calls).toBe(1);
      expect(statuses.filter((s) => s === 200)).toHaveLength(1);
      expect(statuses.filter((s) => s === 409)).toHaveLength(9);
      expect((await webhooks.handle(delivery)).body.duplicate).toBe(true);
    });
  });
}

describe.skipIf(!MONGO_URL)("MongoDB", () => {
  let client: MongoClient;
  let collection: Collection<StripeEventRecord>;
  beforeAll(async () => {
    client = await MongoClient.connect(MONGO_URL!);
    collection = client.db(RUN).collection<StripeEventRecord>("stripe_events");
  });
  afterAll(async () => {
    await client?.db(RUN).dropDatabase();
    await client?.close();
  });

  realStoreSuite("MongoStore", () => new MongoStore(collection));

  test("records processedAt for a TTL index", async () => {
    const store = new MongoStore(collection);
    await store.claim("evt_ttl", 60_000);
    await store.complete("evt_ttl");
    const doc = await collection.findOne({ _id: "evt_ttl" });
    expect(doc?.status).toBe("done");
    expect(doc?.processedAt).toBeInstanceOf(Date);
  });

  test("the two TTL indexes from the README can be created", async () => {
    await collection.createIndex({ processedAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 30 });
    await collection.createIndex(
      { leaseUntil: 1 },
      { expireAfterSeconds: 60 * 60 * 24, partialFilterExpression: { status: "processing" } },
    );
    const indexes = await collection.indexes();
    expect(indexes.find((index) => index.key.leaseUntil === 1)).toMatchObject({
      expireAfterSeconds: 60 * 60 * 24,
      partialFilterExpression: { status: "processing" },
    });
  });
});

describe.skipIf(!REDIS_URL)("Redis (node-redis)", () => {
  const client = createClient({ url: REDIS_URL });
  const prefix = `${RUN}:node-redis:`;
  beforeAll(async () => {
    await client.connect();
  });
  afterAll(async () => {
    for await (const keys of client.scanIterator({ MATCH: `${prefix}*` })) {
      const list = Array.isArray(keys) ? keys : [keys];
      if (list.length) await client.del(list);
    }
    await client.quit();
  });

  realStoreSuite("RedisStore + redis", () => new RedisStore(client, { prefix }));
});

describe.skipIf(!REDIS_URL)("Redis (ioredis)", () => {
  let client: IORedis;
  const prefix = `${RUN}:ioredis:`;
  beforeAll(() => {
    client = new IORedis(REDIS_URL!);
  });
  afterAll(async () => {
    const keys = await client.keys(`${prefix}*`);
    if (keys.length) await client.del(...keys);
    client.disconnect();
  });

  realStoreSuite("RedisStore + ioredis", () => new RedisStore(fromIoredis(client), { prefix }));
});
