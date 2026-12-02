# Contributing to stripe-webhook-kit

Thanks for helping. Bug reports, new stores, framework adapters, documentation and tests are all welcome. Please follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Reporting problems

- **Bugs:** [open a bug report](https://github.com/HassanAarish/stripe-webhook-kit/issues/new?template=bug_report.yml). Include your Node.js, `stripe` and `stripe-webhook-kit` versions, your framework and store, and the smallest code that shows the problem.
- **Ideas:** [open a feature request](https://github.com/HassanAarish/stripe-webhook-kit/issues/new?template=feature_request.yml). For anything big, open an issue before writing code.
- **Security problems** (for example, a way to get an unsigned or replayed event processed): report them privately, see [SECURITY.md](SECURITY.md).

Never paste real Stripe secret keys, webhook signing secrets or customer data into issues.

## Development setup

You need Node.js 22 or newer (`nvm use` reads `.nvmrc`).

```bash
git clone https://github.com/HassanAarish/stripe-webhook-kit.git
cd stripe-webhook-kit
npm install
npm run typecheck   # also type-checks the README examples (tests/readme/)
npm test            # unit tests, no database needed
npm run build
```

### Integration tests (real MongoDB and Redis)

```bash
docker run -d -p 27017:27017 mongo:8
docker run -d -p 6379:6379 redis:7
MONGO_URL=mongodb://127.0.0.1:27017 REDIS_URL=redis://127.0.0.1:6379/15 npm run test:integration
```

They use their own database and key prefix and clean up afterwards. Without `MONGO_URL` / `REDIS_URL` they are skipped.

### Type check as a user would

```bash
npm run test:types
```

This packs the package, installs it in a throwaway project, and type-checks typical user code in CommonJS, ES module and bundler projects.

## Project layout

| Path | What it is |
| :-- | :-- |
| `src/webhooks.ts` | `StripeWebhooks`: verification, claiming, dispatching |
| `src/types.ts` | Public types, including `IdempotencyStore` |
| `src/stores/` | `MemoryStore`, `MongoStore`, `RedisStore` |
| `src/express.ts`, `src/fetch.ts` | Framework adapters |
| `tests/` | Unit tests (`*.test.ts`), integration tests, README type checks |
| `scripts/emit-cts-types.mjs` | Generates the CommonJS `.d.cts` type files after `tsc` |

## Guidelines

- **Correctness first.** Every store must pass the shared contract in `tests/stores.test.ts`, and atomic claiming must hold under concurrency (see `tests/integration.test.ts`).
- **No runtime dependencies.** Stores take the user's own client; describe only the methods you need as an interface.
- **Keep types exact.** `on()` must keep narrowing event types; add a test in the `types` block when you touch them.
- **New store?** Add it under `src/stores/`, export it from `src/index.ts`, run it through the contract tests, add integration tests if a server can run in CI, and document it in the README.
- Add a line under **[Unreleased]** in [CHANGELOG.md](CHANGELOG.md), and use [Conventional Commits](https://www.conventionalcommits.org/) (`feat(stores): add PostgresStore`).

## Pull requests

1. Fork, then create a branch from `main`.
2. Make your change with tests.
3. Run `npm run typecheck`, `npm test` and, if you touched a store, the integration tests.
4. Open the pull request and fill in the template. CI runs unit, integration and consumer type checks.

## Releasing (maintainers)

1. Move the **[Unreleased]** notes under a new version heading in `CHANGELOG.md` and update the links. Commit.
2. `npm version patch|minor|major`, then `git push --follow-tags`.
3. Create a GitHub release for the tag. The [Publish to npm](.github/workflows/publish.yml) workflow runs the checks and publishes with provenance through npm trusted publishing.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
