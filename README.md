# stripe-webhook-kit

[![npm version](https://img.shields.io/npm/v/stripe-webhook-kit.svg)](https://www.npmjs.com/package/stripe-webhook-kit)
[![CI](https://github.com/HassanAarish/stripe-webhook-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/HassanAarish/stripe-webhook-kit/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](https://github.com/HassanAarish/stripe-webhook-kit/blob/main/LICENSE)
[![TypeScript](https://img.shields.io/badge/types-included-blue.svg)](https://www.typescriptlang.org/)

**Stripe webhooks done right.** Signature verification, exactly-once processing and fully typed event handlers, for Express, Next.js, Hono, Bun and any framework that uses `Request`/`Response`.

```ts
const webhooks = new StripeWebhooks({ stripe, secret: process.env.STRIPE_WEBHOOK_SECRET!, store: new MongoStore(db.collection("stripe_events")) });

webhooks.on("invoice.paid", async (event) => {
  const invoice = event.data.object; // typed as Stripe.Invoice
  await activateSubscription(invoice.customer as string);
});

app.post("/webhooks/stripe", expressHandler(webhooks));
```

## Contents

- [Why](#why)
- [Install](#install)
- [Quick start](#quick-start): [Express](#express) · [Next.js](#nextjs-app-router) · [Hono, Bun and others](#hono-bun-and-other-requestresponse-frameworks)
- [Stores](#stores): [MongoDB](#mongodb) · [Redis](#redis) · [Your own](#your-own-store)
- [How it responds to Stripe](#how-it-responds-to-stripe)
- [API](#api)
- [Testing locally](#testing-locally-with-the-stripe-cli)
- [Contributing](#contributing)

## Why

A Stripe webhook endpoint looks simple, but most implementations get at least one of these wrong:

| Pitfall | What goes wrong | What this package does |
| :-- | :-- | :-- |
| **The body is parsed before verifying** | `express.json()` turns the body into an object, the signature can't be checked, and every webhook fails. Or verification is skipped. | Reads the raw bytes itself, and gives a clear error naming the fix if a JSON parser got there first. |
| **Duplicate deliveries** | Stripe can deliver the same event more than once, so the order is fulfilled twice and the email sent twice. | Records each processed event ID and acknowledges duplicates without running your handlers again. |
| **Simultaneous deliveries** | Two copies arrive at the same moment, both pass a "seen it?" check and both run. | Claims events atomically (unique `_id` in MongoDB, `SET NX` in Redis). Exactly one request processes the event. |
| **Failures that are never retried** | The handler fails, but the endpoint already returned 200 (or recorded the event as done), so Stripe never retries. | A failed handler releases the event and returns 500, so Stripe's automatic retry processes it. |
| **A crash mid-processing** | The server dies after claiming the event, and the event is stuck forever. | Claims expire after a lease (5 minutes by default), and a later delivery takes over. While handlers run, the claim is renewed, so a slow handler is never run a second time in parallel. |
| **Huge request bodies** | The endpoint reads whatever is sent into memory before checking the signature. | Refuses bodies over 1 MiB (configurable) with a 413, before keeping them in memory. |
| **Untyped events** | `event.data.object` is `any`, and typos in event names go unnoticed. | `on("invoice.paid", …)` gives you `Stripe.InvoicePaidEvent`; unknown event names don't compile. |

## Install

```bash
npm install stripe-webhook-kit stripe
```

Requires Node.js 20.19+ and `stripe` 14 or newer. TypeScript types are included, for ES module and CommonJS projects. The package has no other dependencies: you pass in your own database client.

## Quick start

### Express

```ts
import express from "express";
import Stripe from "stripe";
import { StripeWebhooks, MongoStore, expressHandler } from "stripe-webhook-kit";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

const webhooks = new StripeWebhooks({
  stripe,
  secret: process.env.STRIPE_WEBHOOK_SECRET!, // whsec_… from the Stripe Dashboard or `stripe listen`
  store: new MongoStore(db.collection("stripe_events")),
});

webhooks
  .on("checkout.session.completed", async (event) => {
    const session = event.data.object; // Stripe.Checkout.Session
    await fulfilOrder(session.id, session.customer_details?.email);
  })
  .on("customer.subscription.deleted", async (event) => {
    await cancelAccess(event.data.object.customer as string); // Stripe.Subscription
  });

const app = express();

// 1. The webhook route first: it needs the raw body.
app.post("/webhooks/stripe", expressHandler(webhooks));

// 2. JSON parsing for the rest of your API afterwards.
app.use(express.json());
```

`express.raw({ type: "application/json" })` in front of the handler also works, but isn't needed.

### Next.js (App Router)

```ts
// app/api/webhooks/stripe/route.ts
import Stripe from "stripe";
import { StripeWebhooks, RedisStore, fetchHandler } from "stripe-webhook-kit";
import { redis } from "@/lib/redis";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

const webhooks = new StripeWebhooks({
  stripe,
  secret: process.env.STRIPE_WEBHOOK_SECRET!,
  store: new RedisStore(redis),
}).on("invoice.paid", async (event) => {
  // …
});

export const POST = fetchHandler(webhooks);
```

### Hono, Bun and other Request/Response frameworks

`fetchHandler(webhooks)` takes a standard `Request` and returns a `Response`:

```ts
// Hono
const handle = fetchHandler(webhooks);
app.post("/webhooks/stripe", (c) => handle(c.req.raw));

// Bun
Bun.serve({ routes: { "/webhooks/stripe": { POST: fetchHandler(webhooks) } } });
```

### Anything else

Call `handle()` with the raw body and the signature header, and send back the result:

```ts
const { status, body } = await webhooks.handle({
  rawBody,                                  // string or bytes, exactly as received
  signature: headers["stripe-signature"],
});
reply.status(status).send(body);
```

## Stores

A store records which events were processed. **Use MongoDB or Redis in production.** The default in-memory store forgets everything on restart and isn't shared between servers.

### MongoDB

```ts
import { MongoStore } from "stripe-webhook-kit";

const store = new MongoStore(db.collection("stripe_events"));            // official driver
const store = new MongoStore(mongoose.connection.collection("stripe_events")); // Mongoose
```

One document per event, with the event ID as `_id`, so claims are atomic. To delete old records automatically, add two TTL indexes once:

```ts
// Processed events, 30 days after processing.
await db.collection("stripe_events").createIndex({ processedAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 30 });
// Claims that were never completed or released (the process died and no retry succeeded),
// 1 day after their lease ran out.
await db.collection("stripe_events").createIndex(
  { leaseUntil: 1 },
  { expireAfterSeconds: 60 * 60 * 24, partialFilterExpression: { status: "processing" } },
);
```

Only processed events have `processedAt`, so the first index never removes a claim. A claim in use is renewed while its handlers run, so its `leaseUntil` stays in the future and the second index doesn't remove it either.

### Redis

```ts
import { RedisStore, fromIoredis } from "stripe-webhook-kit";

const store = new RedisStore(redisClient);              // official `redis` client (v4+)
const store = new RedisStore(fromIoredis(ioredis));     // ioredis

// Options
new RedisStore(redisClient, { prefix: "myapp:stripe:", doneTtlMs: 3 * 24 * 60 * 60 * 1000 });
```

Processed events expire after 3 days by default, which is how long Stripe keeps retrying. `doneTtlMs` must be a positive whole number of milliseconds (the same goes for `MemoryStore`'s `doneTtlMs`).

### Your own store

Implement three methods (and optionally a fourth) to use any database. Each delivery attempt passes its own random `token`: store it with the claim, so one attempt can never release or renew a claim another attempt has taken over.

```ts
import type { IdempotencyStore, ClaimResult } from "stripe-webhook-kit";

class PostgresStore implements IdempotencyStore {
  async claim(eventId: string, leaseMs: number, token?: string): Promise<ClaimResult> {
    // Atomically: insert as "processing" with this token (→ "claimed"), or take over an
    // expired "processing" row and set the token (→ "claimed"), else report "processing" or "done".
  }
  async complete(eventId: string, token?: string): Promise<void> {
    // Mark as "done" (whoever holds the claim: the handlers already ran).
  }
  async release(eventId: string, token?: string): Promise<void> {
    // Delete the row only if it's still "processing" AND still has this token.
  }
  // Optional, recommended: lets slow handlers keep their claim.
  async renew(eventId: string, leaseMs: number, token: string): Promise<boolean> {
    // If the row is "processing" with this token, move its lease to now + leaseMs and return true.
  }
}
```

Stores written for 0.1.x keep working: they just ignore the token, and without `renew` a handler slower than `leaseMs` can still be started a second time by a retry.

## How it responds to Stripe

| Situation | Status | Body |
| :-- | :-- | :-- |
| Processed successfully | `200` | `{ received: true, eventId, type }` |
| No handler for this type | `200` | `{ received: true, unhandled: true, … }` (calls `onUnhandled`) |
| Already processed (duplicate) | `200` | `{ received: true, duplicate: true, … }` |
| Same event being processed by another request | `409` | `{ received: false, error: "Event is already being processed" }`. Stripe retries later. |
| A handler threw | `500` | `{ received: false, error: "Handler failed" }`. The event is released and `onError` is called. Stripe retries. |
| Missing or invalid signature | `400` | `{ received: false, error: … }` |
| Body over `maxBodyBytes` (adapters only) | `413` | `{ received: false, error: "Request body is larger than … bytes" }` |
| Unexpected error, for example the store is down (`fetchHandler`) | `500` | `{ received: false, error: "Internal error" }`. The error goes to the adapter's `onError`. Stripe retries. |

Unexpected errors are thrown by `webhooks.handle()`: `expressHandler` passes them to `next(error)`, and `fetchHandler` answers with the `500` above. That includes errors while checking the signature that aren't a signature mismatch, such as Web Crypto missing on an edge runtime: they are not reported as "invalid signature".

If your handlers succeed but recording the event in the store fails, the response is still `200` (and the failure is logged through `logger.error`): answering with an error would make Stripe deliver the event again and run your handlers twice.

Stripe treats any 2xx as delivered and retries anything else, with backoff, for up to 3 days.

## API

### `new StripeWebhooks(options)`

| Option | Type | Default | Description |
| :-- | :-- | :-- | :-- |
| `stripe` | `Stripe` | **required** | Your Stripe client, used to verify signatures. |
| `secret` | `string \| string[]` | **required** | The endpoint's signing secret (`whsec_…`). Pass several during [secret rotation](https://docs.stripe.com/webhooks#roll-endpoint-secrets): any of them is accepted. |
| `store` | `IdempotencyStore` | `MemoryStore` | Where processed events are recorded. |
| `leaseMs` | `number` | `300000` (5 min) | How long a claim lasts before another request may take over. While handlers run, the claim is renewed every `leaseMs / 3`, so this only matters when a process dies mid-event. Must be a positive whole number. |
| `toleranceSeconds` | `number` | `300` | Maximum age of a signed payload (replay protection). Must be greater than 0: Stripe treats 0 as "no limit", so it is refused. |
| `onError` | `(error, event) => void` | – | Called when a handler throws. |
| `onUnhandled` | `(event) => void` | – | Called for events without a handler. |
| `logger` | `{ info?, warn?, error? }` | silent | For example `console` or a pino logger. |

### `webhooks.on(type, handler)`

Registers a handler for one event type, or `"*"` for every event. Several handlers for a type run in order, followed by `"*"` handlers. All of them must succeed for the event to count as processed. Returns `webhooks`, so calls can be chained.

Handlers receive `(event, context)`:
- **`event`**: the exact Stripe type for that event name, for example `Stripe.CheckoutSessionCompletedEvent`.
- **`context.isRetry`**: `true` when an earlier attempt at this event failed in this process.

Write handlers so they're safe to run again after a partial failure. For example, upsert instead of insert: if a handler fails halfway, the whole event is retried.

### `webhooks.handle({ rawBody, signature })`

Processes one delivery and returns `{ status, body }`. The adapters below use it.

### Adapters

- **`expressHandler(webhooks, options?)`**: Express (and compatible) middleware.
- **`fetchHandler(webhooks, options?)`**: `(request: Request) => Promise<Response>`.

Both accept `{ maxBodyBytes }`: the largest body accepted, in bytes (default `1048576`, 1 MiB). Larger requests get a `413` without being kept in memory. Stripe events are far smaller than that.

`fetchHandler` also accepts `{ onError }`: called with the error when processing a request fails unexpectedly (for example, the store is down), before it answers `500`. Use it to log the error:

```ts
export const POST = fetchHandler(webhooks, { onError: (error) => console.error(error) });
```

`expressHandler` passes such errors to `next(error)`, so Express's error handling applies.

### Types

`EventOf<"invoice.paid">` is the event type for an event name. Also exported: `StripeEventType`, `EventHandler`, `IdempotencyStore`, `ClaimResult`, `StripeWebhooksOptions`, `WebhookResult`.

## Testing locally with the Stripe CLI

```bash
stripe listen --forward-to localhost:3000/webhooks/stripe   # prints a whsec_… secret to use
stripe trigger checkout.session.completed
```

`stripe events resend evt_…` re-delivers an event, so you can see the duplicate handling.

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](https://github.com/HassanAarish/stripe-webhook-kit/blob/main/CONTRIBUTING.md). Security problems: please report them privately, see [SECURITY.md](https://github.com/HassanAarish/stripe-webhook-kit/blob/main/SECURITY.md). Changes are listed in the [changelog](https://github.com/HassanAarish/stripe-webhook-kit/blob/main/CHANGELOG.md).

## License

[MIT](https://github.com/HassanAarish/stripe-webhook-kit/blob/main/LICENSE) © 2026 [Aarish Jafri](https://aarishjafri-dev.vercel.app/)
