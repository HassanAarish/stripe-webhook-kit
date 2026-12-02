import Stripe from "stripe";

export const SECRET = "whsec_test_secret";
export const OTHER_SECRET = "whsec_other_secret";

// No network calls are made: signature checks are pure crypto.
export const stripe: Stripe = new Stripe("sk_test_dummy");

let counter = 0;

/** A minimal Stripe event payload and a valid signature header for it. */
export function signedEvent(
  type: string = "invoice.paid",
  options: { id?: string; secret?: string; object?: Record<string, unknown> } = {},
): { rawBody: string; signature: string; id: string } {
  const id = options.id ?? `evt_test_${++counter}`;
  const rawBody = JSON.stringify({
    id,
    object: "event",
    type,
    api_version: "2026-11-18",
    created: Math.floor(Date.now() / 1000),
    data: { object: options.object ?? { id: "in_123", object: "invoice", amount_paid: 1999 } },
    livemode: false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
  });
  const signature = stripe.webhooks.generateTestHeaderString({ payload: rawBody, secret: options.secret ?? SECRET });
  return { rawBody, signature, id };
}
