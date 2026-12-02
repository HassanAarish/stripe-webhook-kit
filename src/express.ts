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

const readStream = (req: RequestLike): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });

/** Gets the exact bytes Stripe sent, whether or not express.raw() already read them. */
async function rawBodyOf(req: RequestLike): Promise<Buffer | string> {
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === "string") return req.body;
  if (req.body !== undefined && req.body !== null && typeof req.body === "object" && Object.keys(req.body).length > 0) {
    throw new Error(BODY_ALREADY_PARSED);
  }
  if (req.readableEnded) throw new Error(BODY_ALREADY_PARSED);
  return readStream(req);
}

/**
 * Express middleware for a Stripe webhook endpoint.
 *
 * ```ts
 * app.post("/webhooks/stripe", expressHandler(webhooks));
 * app.use(express.json()); // other routes: register JSON parsing AFTER the webhook route
 * ```
 *
 * It reads the raw body itself, so `express.raw()` is optional.
 */
export function expressHandler(webhooks: StripeWebhooks): (req: RequestLike, res: ResponseLike, next: Next) => Promise<void> {
  return async (req, res, next) => {
    try {
      const header = req.headers["stripe-signature"];
      const signature = Array.isArray(header) ? header[0] : header;
      const rawBody = await rawBodyOf(req);
      const result = await webhooks.handle({ rawBody, signature });
      res.status(result.status).json(result.body);
    } catch (error) {
      next(error);
    }
  };
}
