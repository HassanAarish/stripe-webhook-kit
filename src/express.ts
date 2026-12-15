import { BodyTooLargeError, declaredTooLarge, maxBodyBytesOf, tooLarge, type HandlerOptions } from "./body.js";
import type { StripeWebhooks } from "./webhooks.js";

/** The parts of an Express (or compatible) request this middleware uses. */
interface RequestLike {
  body?: unknown;
  headers: Record<string, string | string[] | undefined>;
  readableEnded?: boolean;
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  on(event: "end", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

interface ResponseLike {
  status(code: number): ResponseLike;
  json(body: unknown): unknown;
}

type Next = (error?: unknown) => void;

export const BODY_ALREADY_PARSED: string =
  "stripe-webhook-kit: the request body was already parsed as JSON, so the Stripe signature can't be " +
  "verified. Register the webhook route BEFORE app.use(express.json()), or exclude it from the JSON parser.";

/** Reads the body, but stops keeping it (and fails) as soon as it goes over `max` bytes. */
const readStream = (req: RequestLike, max: number): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    req.on("data", (chunk) => {
      if (failed) return; // keep draining the request, but drop the bytes
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += buffer.length;
      if (size > max) {
        failed = true;
        chunks.length = 0;
        reject(new BodyTooLargeError());
        return;
      }
      chunks.push(buffer);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });

/** Gets the exact bytes Stripe sent, whether or not express.raw() already read them. */
async function rawBodyOf(req: RequestLike, max: number): Promise<Buffer | string> {
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === "string") return req.body;
  if (req.body !== undefined && req.body !== null && typeof req.body === "object" && Object.keys(req.body).length > 0) {
    throw new Error(BODY_ALREADY_PARSED);
  }
  if (req.readableEnded) throw new Error(BODY_ALREADY_PARSED);
  return readStream(req, max);
}

/**
 * Express middleware for a Stripe webhook endpoint.
 *
 * ```ts
 * app.post("/webhooks/stripe", expressHandler(webhooks));
 * app.use(express.json()); // other routes: register JSON parsing AFTER the webhook route
 * ```
 *
 * It reads the raw body itself, so `express.raw()` is optional. Bodies over
 * `maxBodyBytes` (default 1 MiB) are refused with a 413.
 */
export function expressHandler(
  webhooks: StripeWebhooks,
  options?: HandlerOptions,
): (req: RequestLike, res: ResponseLike, next: Next) => Promise<void> {
  const max = maxBodyBytesOf(options);
  return async (req, res, next) => {
    try {
      if (declaredTooLarge(req.headers["content-length"], max)) {
        const result = tooLarge(max);
        res.status(result.status).json(result.body);
        return;
      }
      const header = req.headers["stripe-signature"];
      const signature = Array.isArray(header) ? header[0] : header;
      const rawBody = await rawBodyOf(req, max);
      const result = await webhooks.handle({ rawBody, signature });
      res.status(result.status).json(result.body);
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        const result = tooLarge(max);
        res.status(result.status).json(result.body);
        return;
      }
      next(error);
    }
  };
}
