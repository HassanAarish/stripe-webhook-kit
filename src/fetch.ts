import type { StripeWebhooks } from "./webhooks.js";

/**
 * Handler for frameworks built on the standard Request/Response API:
 * Next.js route handlers, Hono, Bun, Deno, Cloudflare Workers, Remix…
 *
 * ```ts
 * // app/api/webhooks/stripe/route.ts (Next.js)
 * export const POST = fetchHandler(webhooks);
 * ```
 */
export function fetchHandler(webhooks: StripeWebhooks): (request: Request) => Promise<Response> {
  return async (request) => {
    const rawBody = await request.text();
    const result = await webhooks.handle({ rawBody, signature: request.headers.get("stripe-signature") });
    return new Response(JSON.stringify(result.body), {
      status: result.status,
      headers: { "content-type": "application/json" },
    });
  };
}
