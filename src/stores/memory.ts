import type { ClaimResult, IdempotencyStore } from "../types.js";
import { doneTtlMsOf } from "./options.js";

interface Entry {
  status: "processing" | "done";
  /** Lease end for "processing", expiry for "done". */
  until: number;
  /** The attempt that holds a "processing" claim. */
  token?: string;
}

export interface MemoryStoreOptions {
  /** How long processed event IDs are remembered. Default: 3 days (Stripe retries for up to 3 days). */
  doneTtlMs?: number;
  /** Clock, for tests. */
  now?: () => number;
}

/**
 * Keeps processed event IDs in memory. Fine for development and tests, but it is per-process
 * and forgets everything on restart: use MongoStore or RedisStore in production.
 */
export class MemoryStore implements IdempotencyStore {
  readonly #entries = new Map<string, Entry>();
  readonly #doneTtlMs: number;
  readonly #now: () => number;

  constructor(options: MemoryStoreOptions = {}) {
    this.#doneTtlMs = doneTtlMsOf(options.doneTtlMs);
    this.#now = options.now ?? Date.now;
  }

  async claim(eventId: string, leaseMs: number, token?: string): Promise<ClaimResult> {
    const now = this.#now();
    const entry = this.#entries.get(eventId);
    if (entry && entry.until > now) return entry.status;
    this.#entries.set(eventId, { status: "processing", until: now + leaseMs, token });
    return "claimed";
  }

  async complete(eventId: string): Promise<void> {
    this.#entries.set(eventId, { status: "done", until: this.#now() + this.#doneTtlMs });
    this.#sweep();
  }

  async release(eventId: string, token?: string): Promise<void> {
    if (this.#owns(this.#entries.get(eventId), token)) this.#entries.delete(eventId);
  }

  async renew(eventId: string, leaseMs: number, token: string): Promise<boolean> {
    const entry = this.#entries.get(eventId);
    if (!this.#owns(entry, token)) return false;
    entry!.until = this.#now() + leaseMs;
    return true;
  }

  /** Number of remembered events (for tests and monitoring). */
  get size(): number {
    return this.#entries.size;
  }

  #owns(entry: Entry | undefined, token: string | undefined): boolean {
    return entry?.status === "processing" && (token === undefined || entry.token === token);
  }

  #sweep(): void {
    const now = this.#now();
    for (const [id, entry] of this.#entries) if (entry.until <= now) this.#entries.delete(id);
  }
}
