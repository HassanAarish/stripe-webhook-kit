import { declaredTooLarge, maxBodyBytesOf, tooLarge, type HandlerOptions } from "./body.js";
import type { WebhookResult } from "./types.js";
import type { StripeWebhooks } from "./webhooks.js";

/** Reads the body as bytes, stopping as soon as it goes over `max`. Null means too large. */
async function readLimited(request: Request, max: number): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

const respond = (result: WebhookResult): Response =>
  new Response(JSON.stringify(result.body), {
    status: result.status,
    headers: { "content-type": "application/json" },
  });

const INTERNAL_ERROR: WebhookResult = { status: 500, body: { received: false, error: "Internal error" } };

/**
 * Handler for frameworks built on the standard Request/Response API:
 * Next.js route handlers, Hono, Bun, Deno, Cloudflare Workers, Remix…
 *
 * ```ts
 * // app/api/webhooks/stripe/route.ts (Next.js)
 * export const POST = fetchHandler(webhooks);
 * ```
 *
 * Bodies over `maxBodyBytes` (default 1 MiB) are refused with a 413. Unexpected errors (for
 * example, the store is down) give a 500 and are passed to `onError`.
 */
export function fetchHandler(webhooks: StripeWebhooks, options?: HandlerOptions): (request: Request) => Promise<Response> {
  const max = maxBodyBytesOf(options);
  return async (request) => {
    try {
      if (declaredTooLarge(request.headers.get("content-length"), max)) return respond(tooLarge(max));
      const rawBody = await readLimited(request, max);
      if (rawBody === null) return respond(tooLarge(max));
      return respond(await webhooks.handle({ rawBody, signature: request.headers.get("stripe-signature") }));
    } catch (error) {
      // For example, the store is down. Answer 500 so Stripe retries, without showing the
      // error's message to the caller, and hand the error to `onError` to log it.
      try {
        await options?.onError?.(error);
      } catch {
        // A failing onError must not change the response.
      }
      return respond(INTERNAL_ERROR);
    }
  };
}
