import type Stripe from "stripe";
import { MemoryStore } from "./stores/memory.js";
import type {
  AnyEventHandler,
  EventHandler,
  IdempotencyStore,
  StripeEventType,
  StripeWebhooksOptions,
  WebhookInput,
  WebhookResult,
} from "./types.js";

const DEFAULT_LEASE_MS = 5 * 60 * 1000;
const DEFAULT_TOLERANCE_SECONDS = 300;

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * True for Stripe's "signature doesn't match" error. Checked by `type` (and name) rather than
 * `instanceof`, so it works with any stripe version and when several copies are installed.
 */
const isSignatureError = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  ((error as { type?: unknown }).type === "StripeSignatureVerificationError" ||
    (error as { name?: unknown }).name === "StripeSignatureVerificationError");

/**
 * Verifies, de-duplicates and dispatches Stripe webhook events.
 *
 * ```ts
 * const webhooks = new StripeWebhooks({ stripe, secret: process.env.STRIPE_WEBHOOK_SECRET });
 * webhooks.on("invoice.paid", async (event) => {
 *   event.data.object; // typed as Stripe.Invoice
 * });
 * ```
 */
export class StripeWebhooks {
  readonly #options: StripeWebhooksOptions;
  readonly #secrets: readonly string[];
  readonly #store: IdempotencyStore;
  readonly #handlers = new Map<string, AnyEventHandler[]>();
  readonly #retried = new Set<string>();

  constructor(options: StripeWebhooksOptions) {
    if (!options?.stripe) throw new TypeError("stripe-webhook-kit: `stripe` (your Stripe client) is required.");
    const secrets = (Array.isArray(options.secret) ? options.secret : [options.secret]).filter(Boolean) as string[];
    if (secrets.length === 0) {
      throw new TypeError("stripe-webhook-kit: `secret` (the endpoint's whsec_… signing secret) is required.");
    }
    const { toleranceSeconds, leaseMs } = options;
    if (toleranceSeconds !== undefined && !(Number.isFinite(toleranceSeconds) && toleranceSeconds > 0)) {
      // Stripe treats 0 (or less) as "any age", which would turn off replay protection.
      throw new TypeError("stripe-webhook-kit: `toleranceSeconds` must be a number greater than 0.");
    }
    if (leaseMs !== undefined && !(Number.isInteger(leaseMs) && leaseMs > 0)) {
      throw new TypeError("stripe-webhook-kit: `leaseMs` must be a positive whole number.");
    }
    this.#options = options;
    this.#secrets = secrets;
    this.#store = options.store ?? new MemoryStore();
  }

  /** Register a handler for one event type. Several handlers for the same type run in order. */
  on<T extends StripeEventType>(type: T, handler: EventHandler<T>): this;
  /** Register a handler for every event type. Runs after the type-specific handlers. */
  on(type: "*", handler: AnyEventHandler): this;
  on(type: string, handler: AnyEventHandler): this {
    if (typeof handler !== "function") throw new TypeError(`stripe-webhook-kit: handler for "${type}" must be a function.`);
    const list = this.#handlers.get(type) ?? [];
    list.push(handler);
    this.#handlers.set(type, list);
    return this;
  }

  /** The event types that have at least one handler (useful to configure the endpoint in Stripe). */
  get eventTypes(): string[] {
    return [...this.#handlers.keys()].filter((type) => type !== "*");
  }

  /**
   * Process one delivery from Stripe. Framework adapters call this; you can call it directly
   * from any server by passing the raw request body and the `Stripe-Signature` header.
   */
  async handle({ rawBody, signature }: WebhookInput): Promise<WebhookResult> {
    const log = this.#options.logger;
    if (!signature) {
      return { status: 400, body: { received: false, error: "Missing Stripe-Signature header" } };
    }

    const event = await this.#verify(rawBody, signature);
    if (!event) {
      log?.warn?.("stripe-webhook-kit: rejected a webhook with an invalid signature");
      return { status: 400, body: { received: false, error: "Invalid signature" } };
    }
    const meta = { eventId: event.id, type: event.type };

    const leaseMs = this.#options.leaseMs ?? DEFAULT_LEASE_MS;
    const token = globalThis.crypto.randomUUID(); // this attempt's claim, see IdempotencyStore
    const claim = await this.#store.claim(event.id, leaseMs, token);
    if (claim === "done") {
      log?.info?.("stripe-webhook-kit: duplicate event skipped", meta);
      return { status: 200, body: { received: true, duplicate: true, ...meta } };
    }
    if (claim === "processing") {
      // Not 2xx on purpose: if the other attempt fails, Stripe must still retry this event.
      log?.info?.("stripe-webhook-kit: event is being processed by another request", meta);
      return { status: 409, body: { received: false, error: "Event is already being processed", ...meta } };
    }

    const handlers = [...(this.#handlers.get(event.type) ?? []), ...(this.#handlers.get("*") ?? [])];
    const context = { isRetry: this.#retried.has(event.id) };

    const stopRenewing = this.#keepClaim(event.id, leaseMs, token, meta);
    try {
      if (handlers.length === 0) {
        await this.#options.onUnhandled?.(event);
      } else {
        for (const handler of handlers) await handler(event, context);
      }
    } catch (error) {
      stopRenewing();
      if (this.#retried.size >= 10_000) this.#retried.clear(); // only a hint for `isRetry`; never grow without limit
      this.#retried.add(event.id);
      await this.#store.release(event.id, token).catch(() => {});
      log?.error?.("stripe-webhook-kit: handler failed; Stripe will retry", {
        ...meta,
        error: errorMessage(error),
      });
      await Promise.resolve(this.#options.onError?.(error, event)).catch(() => {});
      return { status: 500, body: { received: false, error: "Handler failed", ...meta } };
    }
    stopRenewing();

    try {
      await this.#store.complete(event.id, token);
    } catch (error) {
      // The handlers already ran. Answering 500 would make Stripe deliver the event again and
      // run them twice, so acknowledge it. The claim expires after the lease.
      log?.error?.("stripe-webhook-kit: event processed, but recording it in the store failed", {
        ...meta,
        error: errorMessage(error),
      });
    }
    this.#retried.delete(event.id);
    log?.info?.("stripe-webhook-kit: event processed", meta);
    return {
      status: 200,
      body: { received: true, ...(handlers.length === 0 ? { unhandled: true } : {}), ...meta },
    };
  }

  /**
   * Renews the claim every third of the lease while handlers run, so a handler slower than
   * `leaseMs` doesn't let a retry start the same event in parallel. Returns a stop function.
   */
  #keepClaim(eventId: string, leaseMs: number, token: string, meta: Record<string, unknown>): () => void {
    const store = this.#store;
    if (typeof store.renew !== "function") return () => {};
    const timer = setInterval(() => {
      store.renew!(eventId, leaseMs, token).then(
        (renewed) => {
          if (!renewed) {
            clearInterval(timer);
            this.#options.logger?.warn?.("stripe-webhook-kit: lost the claim on an event while its handlers ran", meta);
          }
        },
        (error) =>
          this.#options.logger?.warn?.("stripe-webhook-kit: could not renew the claim; will try again", {
            ...meta,
            error: errorMessage(error),
          }),
      );
    }, Math.max(1, Math.floor(leaseMs / 3)));
    // Don't keep a Node process alive just for this timer.
    (timer as { unref?: () => void }).unref?.();
    return () => clearInterval(timer);
  }

  /**
   * Returns the verified event, or null when the signature doesn't match any secret. Other
   * errors (for example, no Web Crypto on an edge runtime) are thrown: they are not the
   * sender's fault, and reporting them as "Invalid signature" would hide them.
   */
  async #verify(rawBody: string | Uint8Array, signature: string): Promise<Stripe.Event | null> {
    // Buffer exists in Node; edge runtimes (Workers, Vercel Edge) get the decoded string instead.
    const payload =
      typeof rawBody === "string"
        ? rawBody
        : typeof Buffer !== "undefined"
          ? Buffer.from(rawBody)
          : new TextDecoder().decode(rawBody);
    for (const secret of this.#secrets) {
      try {
        return await this.#options.stripe.webhooks.constructEventAsync(
          payload,
          signature,
          secret,
          this.#options.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS,
        );
      } catch (error) {
        if (!isSignatureError(error)) throw error;
        // Try the next secret (secret rotation); invalid for all → null.
      }
    }
    return null;
  }
}
