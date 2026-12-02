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

    const claim = await this.#store.claim(event.id, this.#options.leaseMs ?? DEFAULT_LEASE_MS);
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

    try {
      if (handlers.length === 0) {
        await this.#options.onUnhandled?.(event);
      } else {
        for (const handler of handlers) await handler(event, context);
      }
    } catch (error) {
      if (this.#retried.size >= 10_000) this.#retried.clear(); // only a hint for `isRetry`; never grow without limit
      this.#retried.add(event.id);
      await this.#store.release(event.id).catch(() => {});
      log?.error?.("stripe-webhook-kit: handler failed; Stripe will retry", {
        ...meta,
        error: error instanceof Error ? error.message : String(error),
      });
      await Promise.resolve(this.#options.onError?.(error, event)).catch(() => {});
      return { status: 500, body: { received: false, error: "Handler failed", ...meta } };
    }

    await this.#store.complete(event.id);
    this.#retried.delete(event.id);
    log?.info?.("stripe-webhook-kit: event processed", meta);
    return {
      status: 200,
      body: { received: true, ...(handlers.length === 0 ? { unhandled: true } : {}), ...meta },
    };
  }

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
      } catch {
        // Try the next secret (secret rotation); invalid for all → null.
      }
    }
    return null;
  }
}
