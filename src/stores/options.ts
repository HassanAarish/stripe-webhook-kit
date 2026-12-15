/** Stripe retries an event for up to 3 days, so processed events are remembered that long by default. */
export const DEFAULT_DONE_TTL_MS: number = 3 * 24 * 60 * 60 * 1000;

/** Checks a store's `doneTtlMs` option and applies the default. */
export function doneTtlMsOf(doneTtlMs: number | undefined): number {
  const value = doneTtlMs ?? DEFAULT_DONE_TTL_MS;
  if (!Number.isInteger(value) || value <= 0) {
    throw new TypeError("stripe-webhook-kit: `doneTtlMs` must be a positive whole number.");
  }
  return value;
}
