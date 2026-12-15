import type { ClaimResult, IdempotencyStore } from "../types.js";
import { doneTtlMsOf } from "./options.js";

/**
 * The parts of a Redis client this store uses, in the shape of the official `redis`
 * (node-redis v4+) client. For `ioredis`, wrap the client with `fromIoredis()`.
 */
export interface RedisClientLike {
  set(key: string, value: string, options?: { NX?: boolean; PX?: number }): Promise<string | null | unknown>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<number | unknown>;
  /**
   * Optional, but recommended: lets the store release and renew claims atomically. Both
   * the `redis` client and `fromIoredis()` provide it.
   */
  eval?(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
}

/**
 * The parts of an ioredis client that `fromIoredis` uses. `set` and `eval` are typed loosely
 * on purpose: ioredis declares them with many overloads, which no single signature can match.
 */
export interface IoredisLike {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  set(...args: any[]): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(...keys: string[]): Promise<number>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  eval?(...args: any[]): Promise<unknown>;
}

/** Adapts an `ioredis` client to the shape RedisStore expects. */
export function fromIoredis(client: IoredisLike): RedisClientLike {
  const adapted: RedisClientLike = {
    set: (key, value, options = {}) => {
      const args: (string | number)[] = [];
      if (options.PX !== undefined) args.push("PX", options.PX);
      if (options.NX) args.push("NX");
      return client.set(key, value, ...args);
    },
    get: (key) => client.get(key),
    del: (key) => client.del(key),
  };
  if (typeof client.eval === "function") {
    adapted.eval = (script, { keys, arguments: args }) => client.eval!(script, keys.length, ...keys, ...args);
  }
  return adapted;
}

export interface RedisStoreOptions {
  /** Key prefix. Default: "stripe-webhook-kit:". */
  prefix?: string;
  /** How long processed event IDs are kept. Default: 3 days (Stripe retries for up to 3 days). */
  doneTtlMs?: number;
}

// Delete or extend the key only if it still holds this attempt's claim, in one atomic step.
const RELEASE_SCRIPT = `if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) end return 0`;
const RENEW_SCRIPT = `if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("PEXPIRE", KEYS[1], ARGV[2]) end return 0`;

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
    const prefix = options.prefix ?? "stripe-webhook-kit:";
    if (typeof prefix !== "string") throw new TypeError("stripe-webhook-kit: RedisStore `prefix` must be a string.");
    this.#prefix = prefix;
    // Redis refuses a PX of 0, a negative or a fractional number, which would fail every webhook.
    this.#doneTtlMs = doneTtlMsOf(options.doneTtlMs);
  }

  async claim(eventId: string, leaseMs: number, token?: string): Promise<ClaimResult> {
    const key = this.#prefix + eventId;
    // The key expires after the lease, so a crashed attempt never blocks the event for long.
    const ok = await this.#client.set(key, claimValue(token), { NX: true, PX: leaseMs });
    if (ok === "OK") return "claimed";
    const status = await this.#client.get(key);
    if (status === null) return this.claim(eventId, leaseMs, token); // expired in between: try again
    return status === "done" ? "done" : "processing";
  }

  async complete(eventId: string): Promise<void> {
    await this.#client.set(this.#prefix + eventId, "done", { PX: this.#doneTtlMs });
  }

  async release(eventId: string, token?: string): Promise<void> {
    const key = this.#prefix + eventId;
    const value = claimValue(token);
    if (this.#client.eval) {
      await this.#client.eval(RELEASE_SCRIPT, { keys: [key], arguments: [value] });
    } else if ((await this.#client.get(key)) === value) {
      await this.#client.del(key);
    }
  }

  async renew(eventId: string, leaseMs: number, token: string): Promise<boolean> {
    const key = this.#prefix + eventId;
    const value = claimValue(token);
    if (this.#client.eval) {
      return Number(await this.#client.eval(RENEW_SCRIPT, { keys: [key], arguments: [value, String(leaseMs)] })) === 1;
    }
    if ((await this.#client.get(key)) !== value) return false;
    await this.#client.set(key, value, { PX: leaseMs });
    return true;
  }
}

const claimValue = (token: string | undefined): string => (token === undefined ? "processing" : `processing:${token}`);
