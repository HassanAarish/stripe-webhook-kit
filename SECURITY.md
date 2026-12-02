# Security Policy

This package sits in the payment path of the applications that use it, so security reports are taken seriously.

## Supported versions

Security fixes are released for the latest published version.

| Version        | Supported |
| :------------- | :-------- |
| Latest `0.x`   | Yes       |
| Older versions | No        |

## Reporting a vulnerability

**Please don't report security problems in a public issue.** Examples include a way to get an unsigned, tampered or replayed event processed, a way to make an event be processed twice, or a way to block events from being processed.

Report privately through GitHub instead:

1. Go to the repository's [Security tab](https://github.com/HassanAarish/stripe-webhook-kit/security).
2. Click **Report a vulnerability**.
3. Describe the problem, the affected version, and how to reproduce it.

You should hear back within 7 days. Once confirmed, a fix is released as soon as possible, and you'll be credited in the changelog unless you'd rather not be.

## Using it safely

- **Keep your signing secret (`whsec_…`) and Stripe secret key out of your code and repository.** Load them from environment variables or a secrets manager.
- **Use a shared store in production** (`MongoStore`, `RedisStore` or your own). The default `MemoryStore` isn't shared between servers and forgets everything on restart, so duplicates would be processed again.
- **Keep `toleranceSeconds` small** (the default is 5 minutes). It limits how old a signed payload can be, which protects against replayed requests.
- **Set `leaseMs` longer than your slowest handler.** Otherwise a second delivery could take over an event that is still being processed.
- **Make handlers safe to re-run after a partial failure,** for example by using upserts, because a failed event is retried as a whole.
