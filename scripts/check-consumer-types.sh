#!/usr/bin/env bash
# Packs the package, installs it in a throwaway project, and type-checks typical user code
# in a CommonJS, an ES module and a bundler-style TypeScript project. This catches problems
# that the package's own tests can't see, such as mismatched Stripe types between CommonJS
# and ES module projects.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "${WORK:?}"' EXIT

cd "$ROOT"
npm pack --pack-destination "$WORK" >/dev/null
cd "$WORK"
npm init -y >/dev/null
npm install --no-audit --no-fund ./stripe-webhook-kit-*.tgz stripe typescript @types/node >/dev/null

cat > use.ts <<'EOF'
import Stripe from "stripe";
import { StripeWebhooks, MongoStore, RedisStore, fromIoredis, type EventOf } from "stripe-webhook-kit";

const stripe = new Stripe("sk_test_x");
const webhooks = new StripeWebhooks({ stripe, secret: "whsec_x" });

async function onPaid(event: Stripe.InvoicePaidEvent): Promise<void> {
  const invoice: Stripe.Invoice = event.data.object;
  void invoice;
}
webhooks.on("invoice.paid", onPaid);
webhooks.on("checkout.session.completed", (event) => {
  const session: Stripe.Checkout.Session = event.data.object;
  void session;
});
const typed: EventOf<"customer.subscription.deleted"> | null = null;
void typed; void MongoStore; void RedisStore; void fromIoredis;
EOF

status=0
for mode in "commonjs:nodenext:nodenext" "module:nodenext:nodenext" "module:bundler:esnext"; do
  IFS=: read -r type resolution module <<< "$mode"
  npm pkg set type="$type" >/dev/null
  if npx tsc --noEmit --strict --esModuleInterop --skipLibCheck --module "$module" --moduleResolution "$resolution" use.ts; then
    echo "✓ types OK in a ${type} project (moduleResolution: ${resolution})"
  else
    echo "✗ type errors in a ${type} project (moduleResolution: ${resolution})"
    status=1
  fi
done

npm pkg set type=commonjs >/dev/null
node -e 'require(require("path").resolve("node_modules/stripe-webhook-kit")); console.log("✓ main works (tools that ignore exports)")'
node -e 'const { StripeWebhooks } = require("stripe-webhook-kit"); if (typeof StripeWebhooks !== "function") process.exit(1); console.log("✓ require() works")'
node --input-type=module -e 'const { StripeWebhooks } = await import("stripe-webhook-kit"); if (typeof StripeWebhooks !== "function") process.exit(1); console.log("✓ import works")'
exit $status
