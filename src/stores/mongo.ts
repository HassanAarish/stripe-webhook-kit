import type { ClaimResult, IdempotencyStore } from "../types.js";

/** The stored document. `_id` is the Stripe event ID. */
export interface StripeEventRecord {
  _id: string;
  status: "processing" | "done";
  /** When a "processing" claim expires. Kept on "done" documents, but no longer used there. */
  leaseUntil: Date;
  /** Token of the delivery attempt that holds a "processing" claim. */
  owner?: string;
  /** Set only when the event is processed ("done"). */
  processedAt?: Date;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * The parts of a MongoDB collection this store uses. Any collection from the official
 * `mongodb` driver fits (`db.collection("stripe_events")`), as does one from Mongoose.
 *
 * Parameters are typed loosely on purpose: a default `Collection<Document>` expects an
 * ObjectId `_id`, but this store uses the Stripe event ID (a string) as `_id`, which is
 * what makes claims atomic.
 */
export interface MongoCollectionLike {
  insertOne(doc: any, ...rest: any[]): Promise<unknown>;
  findOneAndUpdate(filter: any, update: any, ...rest: any[]): Promise<unknown>;
  findOne(filter: any, ...rest: any[]): Promise<unknown>;
  updateOne(filter: any, update: any, ...rest: any[]): Promise<unknown>;
  deleteOne(filter: any, ...rest: any[]): Promise<unknown>;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

export interface MongoStoreOptions {
  /** Clock, for tests. */
  now?: () => Date;
}

const isDuplicateKeyError = (error: unknown): boolean =>
  typeof error === "object" && error !== null && (error as { code?: unknown }).code === 11000;

/** findOneAndUpdate returns the document (driver v6+) or `{ value }` (older drivers). */
const unwrap = (result: unknown): unknown =>
  result && typeof result === "object" && "value" in result && !("_id" in result)
    ? (result as { value: unknown }).value
    : result;

/**
 * Stores processed events in a MongoDB collection, one document per event.
 *
 * ```ts
 * const store = new MongoStore(db.collection("stripe_events"));
 * ```
 *
 * Claims are atomic thanks to the unique `_id`, so it is safe with several servers.
 * Optionally add two TTL indexes to drop old records. Processed events have `processedAt`:
 * `db.collection("stripe_events").createIndex({ processedAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 30 })`
 * Claims that were never completed or released (the process died, and no retry succeeded)
 * have no `processedAt`, so they need a second, partial index on `leaseUntil`:
 * `db.collection("stripe_events").createIndex({ leaseUntil: 1 }, { expireAfterSeconds: 60 * 60 * 24, partialFilterExpression: { status: "processing" } })`
 * A claim in use is renewed while its handlers run, so its `leaseUntil` stays in the future
 * and this index never removes it.
 */
export class MongoStore implements IdempotencyStore {
  readonly #collection: MongoCollectionLike;
  readonly #now: () => Date;

  constructor(collection: MongoCollectionLike, options: MongoStoreOptions = {}) {
    if (!collection) throw new TypeError("stripe-webhook-kit: MongoStore needs a collection.");
    this.#collection = collection;
    this.#now = options.now ?? (() => new Date());
  }

  async claim(eventId: string, leaseMs: number, token?: string): Promise<ClaimResult> {
    const now = this.#now();
    const leaseUntil = new Date(now.getTime() + leaseMs);
    const owner = token === undefined ? {} : { owner: token };
    try {
      await this.#collection.insertOne({ _id: eventId, status: "processing", leaseUntil, ...owner });
      return "claimed";
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
    }
    // Already known: take over only an expired claim (the previous attempt died).
    const takenOver = unwrap(
      await this.#collection.findOneAndUpdate(
        { _id: eventId, status: "processing", leaseUntil: { $lt: now } },
        { $set: { leaseUntil, ...owner } },
      ),
    );
    if (takenOver) return "claimed";
    const existing = (await this.#collection.findOne({ _id: eventId })) as StripeEventRecord | null;
    if (!existing) return this.claim(eventId, leaseMs, token); // released in between: try again
    return existing.status === "done" ? "done" : "processing";
  }

  async complete(eventId: string): Promise<void> {
    await this.#collection.updateOne({ _id: eventId }, { $set: { status: "done", processedAt: this.#now() } });
  }

  async release(eventId: string, token?: string): Promise<void> {
    // The owner filter makes this atomic: a claim another attempt has taken over stays.
    await this.#collection.deleteOne({ _id: eventId, status: "processing", ...(token === undefined ? {} : { owner: token }) });
  }

  async renew(eventId: string, leaseMs: number, token: string): Promise<boolean> {
    const leaseUntil = new Date(this.#now().getTime() + leaseMs);
    const renewed = unwrap(
      await this.#collection.findOneAndUpdate({ _id: eventId, status: "processing", owner: token }, { $set: { leaseUntil } }),
    );
    return Boolean(renewed);
  }
}
