# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.0] - 2026-12-15

### Fixed

- Every error while checking the signature was answered as "Invalid signature" (400). Only a signature mismatch is now; other errors, such as Web Crypto missing on an edge runtime, are thrown, so `expressHandler` passes them to `next(error)` and `fetchHandler` answers 500.
- `toleranceSeconds: 0` (or less) silently turned off Stripe's replay protection. `toleranceSeconds` must now be greater than 0, and `leaseMs` a positive whole number; other values throw a `TypeError` in the `StripeWebhooks` constructor.
- A `doneTtlMs` of 0, a negative or a fractional number made every `RedisStore.complete()` fail, because Redis refuses such an expiry. `MemoryStore` and `RedisStore` now refuse it when created, and `RedisStore` refuses a `prefix` that isn't a string.
- `fetchHandler` let unexpected errors (for example, the store being down) escape as exceptions. It now answers 500 with `{ received: false, error: "Internal error" }`, without the error's message.
- MongoDB: claims that were never completed or released have no `processedAt`, so the documented TTL index never removed them. The README and `MongoStore` docs now add a second, partial TTL index on `leaseUntil` for them.

### Added

- `onError` option for `fetchHandler(webhooks, { onError })`, called with unexpected errors before the 500 response.

## [0.2.0] - 2026-12-15

### Fixed

- A handler slower than `leaseMs` could run twice: Stripe's retry took over the expired claim while the first attempt was still running. Claims are now renewed every `leaseMs / 3` while handlers run.
- A failed attempt could delete the claim of another attempt that had taken over the event. Each attempt now has its own token, and `release` only removes the claim it owns (atomically in MongoDB, and in Redis through a Lua script when the client has `eval`).
- When the handlers succeeded but recording the event in the store failed, the response was a 500, so Stripe delivered the event again and the handlers ran twice. The response is now 200 and the failure is logged.
- `expressHandler` and `fetchHandler` read the whole request body into memory, whatever its size, before checking the signature. Bodies over 1 MiB now get a 413.

### Added

- `maxBodyBytes` option for `expressHandler(webhooks, options)` and `fetchHandler(webhooks, options)`, and the `HandlerOptions` type.
- `IdempotencyStore` methods receive the attempt's `token`, and stores can implement an optional `renew(eventId, leaseMs, token)`. Existing custom stores keep working unchanged.
- `RedisClientLike` has an optional `eval`; the `redis` client and `fromIoredis()` provide it.

## [0.1.1] - 2026-12-11

### Fixed

- `package.json` now has `"main"`, so tools that don't read `"exports"` (older bundlers and test runners), and `require()` of the package's folder, can find the package. Normal `import` and `require()` already worked.

## [0.1.0] - 2026-12-02

First release.

### Added

- `StripeWebhooks`: verifies the Stripe signature, records each event so it is processed exactly once, and calls the handlers registered with `on(type, handler)` or `on("*", handler)`.
- Fully typed handlers: `on("invoice.paid", …)` receives `Stripe.InvoicePaidEvent`, and unknown event names don't compile. `EventOf<"…">` gives the type of any event.
- Secret rotation: `secret` accepts several signing secrets.
- Exactly-once processing: duplicates are acknowledged without running handlers; a failed handler releases the event and returns 500 so Stripe retries; a concurrent delivery of the same event gets 409; abandoned claims are taken over after a lease (5 minutes by default).
- Stores: `MemoryStore` (development), `MongoStore` (official driver or Mongoose) and `RedisStore` (`redis` client, or `ioredis` through `fromIoredis()`), plus the `IdempotencyStore` interface for any other database.
- Adapters: `expressHandler()` for Express, with a clear error when `express.json()` already parsed the body, and `fetchHandler()` for Request/Response frameworks such as Next.js, Hono and Bun.
- `onError`, `onUnhandled` and `logger` options.
- ES module build with type definitions for ES module and CommonJS projects. It can also be loaded with `require()` on Node.js 20.19+.

[Unreleased]: https://github.com/HassanAarish/stripe-webhook-kit/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/HassanAarish/stripe-webhook-kit/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/HassanAarish/stripe-webhook-kit/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/HassanAarish/stripe-webhook-kit/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/HassanAarish/stripe-webhook-kit/releases/tag/v0.1.0
