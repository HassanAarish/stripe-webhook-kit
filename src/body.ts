import type { WebhookResult } from "./types.js";

/** Options shared by the framework adapters. */
export interface HandlerOptions {
  /**
   * Largest request body accepted, in bytes. Larger requests get a 413 before the body is
   * kept in memory or verified. Default: 1 MiB (Stripe events are far smaller).
   */
  maxBodyBytes?: number;
  /**
   * `fetchHandler` only. Called when processing a request fails unexpectedly (for example,
   * the store is unreachable); the response is then a 500, which Stripe retries. Use it to
   * log the error. `expressHandler` passes such errors to `next(error)` instead.
   */
  onError?: (error: unknown) => void | Promise<void>;
}

export const DEFAULT_MAX_BODY_BYTES: number = 1024 * 1024;

export const tooLarge = (maxBodyBytes: number): WebhookResult => ({
  status: 413,
  body: { received: false, error: `Request body is larger than ${maxBodyBytes} bytes` },
});

/** Thrown internally while reading a body that goes over the limit. */
export class BodyTooLargeError extends Error {}

export function maxBodyBytesOf(options: HandlerOptions | undefined): number {
  const max = options?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isInteger(max) || max <= 0) {
    throw new TypeError("stripe-webhook-kit: `maxBodyBytes` must be a positive whole number.");
  }
  return max;
}

/** True when a Content-Length header already shows the body is over the limit. */
export function declaredTooLarge(contentLength: string | string[] | null | undefined, max: number): boolean {
  const value = Array.isArray(contentLength) ? contentLength[0] : contentLength;
  if (!value) return false;
  const length = Number(value);
  return Number.isFinite(length) && length > max;
}
