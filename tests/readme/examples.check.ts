// Type-checks the code shown in the README (compiled by `npm run typecheck`, never run).
import express from "express";
import Stripe from "stripe";
import { MongoClient } from "mongodb";
import { createClient } from "redis";
import { Redis as IORedis } from "ioredis";
import {
  StripeWebhooks, MongoStore, RedisStore, expressHandler, fetchHandler, fromIoredis,
  type IdempotencyStore, type ClaimResult, type EventOf,
} from "../../src/index.js";

declare function fulfilOrder(id: string, email: string | null | undefined): Promise<void>;
declare function cancelAccess(customerId: string): Promise<void>;
declare function activateSubscription(customerId: string): Promise<void>;

export async function readmeExamples(): Promise<void> {
  const db = (await MongoClient.connect("mongodb://x")).db("app");
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

  // Intro + Express quick start (default Collection<Document>)
  const webhooks = new StripeWebhooks({
    stripe,
    secret: process.env.STRIPE_WEBHOOK_SECRET!,
    store: new MongoStore(db.collection("stripe_events")),
  });
  webhooks.on("invoice.paid", async (event) => {
    const invoice = event.data.object;
    await activateSubscription(invoice.customer as string);
  });
  webhooks
    .on("checkout.session.completed", async (event) => {
      const session = event.data.object;
      await fulfilOrder(session.id, session.customer_details?.email);
    })
    .on("customer.subscription.deleted", async (event) => {
      await cancelAccess(event.data.object.customer as string);
    });
  const app = express();
  app.post("/webhooks/stripe", expressHandler(webhooks));
  app.post("/webhooks/stripe-raw", express.raw({ type: "application/json" }), expressHandler(webhooks));
  app.use(express.json());

  // Next.js / fetch
  const redis = createClient();
  const nextWebhooks = new StripeWebhooks({ stripe, secret: "whsec_x", store: new RedisStore(redis) });
  const POST: (request: Request) => Promise<Response> = fetchHandler(nextWebhooks);
  void POST;
  const POST_WITH_ON_ERROR = fetchHandler(nextWebhooks, { onError: (error) => console.error(error) });
  void POST_WITH_ON_ERROR;

  // Redis variants
  new RedisStore(fromIoredis(new IORedis()));
  new RedisStore(redis, { prefix: "myapp:stripe:", doneTtlMs: 3 * 24 * 60 * 60 * 1000 });

  // TTL indexes
  await db.collection("stripe_events").createIndex({ processedAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 30 });
  await db.collection("stripe_events").createIndex(
    { leaseUntil: 1 },
    { expireAfterSeconds: 60 * 60 * 24, partialFilterExpression: { status: "processing" } },
  );

  // handle() directly
  const { status, body } = await webhooks.handle({ rawBody: "{}", signature: "t=1" });
  void status; void body;

  // Secret rotation
  new StripeWebhooks({ stripe, secret: ["whsec_old", "whsec_new"] });

  const e: EventOf<"invoice.paid"> | null = null;
  void e;
}

// "Your own store"
export class PostgresStore implements IdempotencyStore {
  async claim(_eventId: string, _leaseMs: number): Promise<ClaimResult> { return "claimed"; }
  async complete(_eventId: string): Promise<void> {}
  async release(_eventId: string): Promise<void> {}
}
