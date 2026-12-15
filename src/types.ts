import type Stripe from "stripe";

/** Every Stripe event type, e.g. "invoice.paid" or "checkout.session.completed". */
export type StripeEventType = Stripe.Event["type"];

/** The exact Stripe event type for an event name, e.g. EventOf<"invoice.paid"> is Stripe.InvoicePaidEvent. */
export type EventOf<T extends StripeEventType> = Extract<Stripe.Event, { type: T }>;

/** Extra information passed to every handler. */
export interface HandlerContext {
  /** True when Stripe is re-delivering an event that a previous attempt failed to process. */
  isRetry: boolean;
}

export type EventHandler<T extends StripeEventType> = (
  event: EventOf<T>,
  context: HandlerContext,
) => unknown | Promise<unknown>;

export type AnyEventHandler = (event: Stripe.Event, context: HandlerContext) => unknown | Promise<unknown>;

/**
 * Result of trying to claim an event before processing it:
 * - "claimed": this request should process it now
 * - "processing": another request is processing it right now (Stripe should retry later)
 * - "done": it was already processed successfully (acknowledge and skip)
 */
export type ClaimResult = "claimed" | "processing" | "done";

/**
 * Where processed event IDs are recorded, so each event is handled once even when Stripe
 * delivers it more than once. Implement this to use any database.
 *
 * Every delivery attempt has its own random `token`. Store it with the claim, so that one
 * attempt can never release or renew a claim that another attempt has taken over.
 * (Stores written before tokens existed still work: they just ignore the argument.)
 */
export interface IdempotencyStore {
  /**
   * Atomically claim an event for processing. A claim older than `leaseMs` is treated as
   * abandoned (for example, the process crashed) and can be claimed again.
   */
  claim(eventId: string, leaseMs: number, token?: string): Promise<ClaimResult>;
  /**
   * Mark an event as processed successfully. Done even if another attempt holds the claim:
   * the handlers have already run, so the event must not run again.
   */
  complete(eventId: string, token?: string): Promise<void>;
  /**
   * Give up a claim after a failure, so Stripe's retry can process the event again.
   * Only remove the claim if it still belongs to `token`.
   */
  release(eventId: string, token?: string): Promise<void>;
  /**
   * Optional. Extend a claim that still belongs to `token` by `leaseMs` from now, and
   * return whether it did. Called while handlers run, so a slow handler keeps its claim
   * and a retry can't start the same event a second time.
   */
  renew?(eventId: string, leaseMs: number, token: string): Promise<boolean>;
}

export interface Logger {
  info?(message: string, details?: Record<string, unknown>): void;
  warn?(message: string, details?: Record<string, unknown>): void;
  error?(message: string, details?: Record<string, unknown>): void;
}

export interface StripeWebhooksOptions {
  /** Your Stripe client: `new Stripe(secretKey)`. Used to verify signatures. */
  stripe: Stripe;
  /**
   * The endpoint's signing secret (`whsec_…`). Pass an array while rotating secrets:
   * a payload signed with any of them is accepted.
   */
  secret: string | readonly string[];
  /** Where processed events are recorded. Defaults to an in-memory store (development only). */
  store?: IdempotencyStore;
  /** How long a claim lasts before another request may take over. Default: 5 minutes. */
  leaseMs?: number;
  /** Allowed age of a signed payload, in seconds. Default: 300 (Stripe's default). */
  toleranceSeconds?: number;
  /** Called when a handler throws. The event is released so Stripe retries it. */
  onError?: (error: unknown, event: Stripe.Event) => void | Promise<void>;
  /** Called for events with no handler. They are acknowledged so Stripe stops sending them. */
  onUnhandled?: (event: Stripe.Event) => void | Promise<void>;
  /** Optional logger, e.g. `console` or a pino instance. Silent by default. */
  logger?: Logger;
}

/** Framework-independent input: the exact bytes Stripe sent and its signature header. */
export interface WebhookInput {
  rawBody: string | Uint8Array;
  signature: string | null | undefined;
}

/** Framework-independent output: the HTTP status and JSON body to send back to Stripe. */
export interface WebhookResult {
  status: number;
  body: {
    received: boolean;
    duplicate?: boolean;
    unhandled?: boolean;
    error?: string;
    eventId?: string;
    type?: string;
  };
}
