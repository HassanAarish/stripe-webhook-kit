# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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

[Unreleased]: https://github.com/HassanAarish/stripe-webhook-kit/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/HassanAarish/stripe-webhook-kit/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/HassanAarish/stripe-webhook-kit/releases/tag/v0.1.0
