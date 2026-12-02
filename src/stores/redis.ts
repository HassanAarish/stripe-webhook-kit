import type { ClaimResult, IdempotencyStore } from "../types.js";

/**
 * The parts of a Redis client this store uses, in the shape of the official `redis`
 * (node-redis v4+) client. For `ioredis`, wrap the client with `fromIoredis()`.
 */
export interface RedisClientLike {
  set(key: string, value: string, options?: { NX?: boolean; PX?: number }): Promise<string | null | unknown>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<number | unknown>;
}

/**
 * The parts of an ioredis client that `fromIoredis` uses. `set` is typed loosely on purpose:
 * ioredis declares it with dozens of overloads, which no single signature can match.
 */
export interface IoredisLike {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  set(...args: any[]): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(...keys: string[]): Promise<number>;
}

/** Adapts an `ioredis` client to the shape RedisStore expects. */
export function fromIoredis(client: IoredisLike): RedisClientLike {
  return {
    set: (key, value, options = {}) => {
      const args: (string | number)[] = [];
      if (options.PX !== undefined) args.push("PX", options.PX);
      if (options.NX) args.push("NX");
      return client.set(key, value, ...args);
    },
    get: (key) => client.get(key),
    del: (key) => client.del(key),
  };
}

export interface RedisStoreOptions {
  /** Key prefix. Default: "stripe-webhook-kit:". */
  prefix?: string;
  /** How long processed event IDs are kept. Default: 3 days (Stripe retries for up to 3 days). */
  doneTtlMs?: number;
}

/**
 * Stores processed events in Redis with automatic expiry. Claims use `SET NX`, so it is
 * safe with several servers.
 *
 * ```ts
 * const store = new RedisStore(redisClient);              // node-redis
 * const store = new RedisStore(fromIoredis(ioredis));     // ioredis
 * ```
 */
export class RedisStore implements IdempotencyStore {
  readonly #client: RedisClientLike;
  readonly #prefix: string;
  readonly #doneTtlMs: number;

  constructor(client: RedisClientLike, options: RedisStoreOptions = {}) {
    if (!client) throw new TypeError("stripe-webhook-kit: RedisStore needs a Redis client.");
    this.#client = client;
    this.#prefix = options.prefix ?? "stripe-webhook-kit:";
    this.#doneTtlMs = options.doneTtlMs ?? 3 * 24 * 60 * 60 * 1000;
  }

  async claim(eventId: string, leaseMs: number): Promise<ClaimResult> {
    const key = this.#prefix + eventId;
    // The key expires after the lease, so a crashed attempt never blocks the event for long.
    const ok = await this.#client.set(key, "processing", { NX: true, PX: leaseMs });
    if (ok === "OK") return "claimed";
    const status = await this.#client.get(key);
    if (status === null) return this.claim(eventId, leaseMs); // expired in between: try again
    return status === "done" ? "done" : "processing";
  }

  async complete(eventId: string): Promise<void> {
    await this.#client.set(this.#prefix + eventId, "done", { PX: this.#doneTtlMs });
  }

  async release(eventId: string): Promise<void> {
    const key = this.#prefix + eventId;
    if ((await this.#client.get(key)) === "processing") await this.#client.del(key);
  }
}
