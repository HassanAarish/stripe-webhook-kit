import { describe, expect, test, vi } from "vitest";
import type Stripe from "stripe";
import { MemoryStore, StripeWebhooks } from "../src/index.js";
import { OTHER_SECRET, SECRET, signedEvent, stripe } from "./helpers.js";

const make = (options: Partial<ConstructorParameters<typeof StripeWebhooks>[0]> = {}) =>
  new StripeWebhooks({ stripe, secret: SECRET, ...options });

describe("signature verification", () => {
  test("rejects a missing signature", async () => {
    const result = await make().handle({ rawBody: "{}", signature: undefined });
    expect(result).toEqual({ status: 400, body: { received: false, error: "Missing Stripe-Signature header" } });
  });

  test("rejects a wrong signature and a tampered body", async () => {
    const webhooks = make();
    const { rawBody } = signedEvent();
    expect((await webhooks.handle({ rawBody, signature: "t=1,v1=bad" })).status).toBe(400);

    const { signature } = signedEvent();
    const tampered = rawBody.replace("1999", "1");
    expect((await webhooks.handle({ rawBody: tampered, signature })).body.error).toBe("Invalid signature");
  });

  test("accepts any of several secrets (secret rotation)", async () => {
    const webhooks = make({ secret: [SECRET, OTHER_SECRET] });
    const signedWithNew = signedEvent("invoice.paid", { secret: OTHER_SECRET });
    expect((await webhooks.handle(signedWithNew)).status).toBe(200);
  });

  test("accepts the body as bytes", async () => {
    const { rawBody, signature } = signedEvent();
    const result = await make().handle({ rawBody: new TextEncoder().encode(rawBody), signature });
    expect(result.status).toBe(200);
  });

  test("requires a stripe client and a secret", () => {
    expect(() => new StripeWebhooks({ stripe, secret: "" })).toThrow(/secret/);
    expect(() => new StripeWebhooks({ stripe: undefined as unknown as Stripe, secret: SECRET })).toThrow(/stripe/);
  });
});

describe("dispatching", () => {
  test("calls the handler for the event type with the parsed event", async () => {
    const paid = vi.fn();
    const failed = vi.fn();
    const webhooks = make().on("invoice.paid", paid).on("invoice.payment_failed", failed);
    const delivery = signedEvent("invoice.paid");

    const result = await webhooks.handle(delivery);

    expect(result).toEqual({ status: 200, body: { received: true, eventId: delivery.id, type: "invoice.paid" } });
    expect(paid).toHaveBeenCalledOnce();
    expect(paid.mock.calls[0]?.[0].data.object.amount_paid).toBe(1999);
    expect(paid.mock.calls[0]?.[1]).toEqual({ isRetry: false });
    expect(failed).not.toHaveBeenCalled();
  });

  test("runs several handlers in order, then wildcard handlers", async () => {
    const order: string[] = [];
    const webhooks = make()
      .on("*", () => void order.push("wildcard"))
      .on("invoice.paid", () => void order.push("first"))
      .on("invoice.paid", async () => void order.push("second"));
    await webhooks.handle(signedEvent("invoice.paid"));
    expect(order).toEqual(["first", "second", "wildcard"]);
  });

  test("acknowledges events without a handler and reports them", async () => {
    const onUnhandled = vi.fn();
    const result = await make({ onUnhandled }).handle(signedEvent("customer.created"));
    expect(result.status).toBe(200);
    expect(result.body.unhandled).toBe(true);
    expect(onUnhandled).toHaveBeenCalledOnce();
  });

  test("lists the event types with handlers", () => {
    const webhooks = make().on("invoice.paid", () => {}).on("*", () => {}).on("customer.created", () => {});
    expect(webhooks.eventTypes).toEqual(["invoice.paid", "customer.created"]);
  });
});

describe("exactly-once processing", () => {
  test("processes a re-delivered event only once", async () => {
    const handler = vi.fn();
    const webhooks = make().on("invoice.paid", handler);
    const delivery = signedEvent();

    const first = await webhooks.handle(delivery);
    const second = await webhooks.handle(delivery);

    expect(first.status).toBe(200);
    expect(second).toEqual({
      status: 200,
      body: { received: true, duplicate: true, eventId: delivery.id, type: "invoice.paid" },
    });
    expect(handler).toHaveBeenCalledOnce();
  });

  test("a failed handler releases the event so Stripe's retry processes it", async () => {
    const onError = vi.fn();
    let attempts = 0;
    const contexts: unknown[] = [];
    const webhooks = make({ onError }).on("invoice.paid", (_event, context) => {
      contexts.push(context);
      attempts += 1;
      if (attempts === 1) throw new Error("database down");
    });
    const delivery = signedEvent();

    const failed = await webhooks.handle(delivery);
    expect(failed.status).toBe(500);
    expect(failed.body.error).toBe("Handler failed");
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "database down" }), expect.anything());

    const retried = await webhooks.handle(delivery);
    expect(retried.status).toBe(200);
    expect(contexts).toEqual([{ isRetry: false }, { isRetry: true }]);
  });

  test("a concurrent delivery of the same event gets 409 so Stripe retries later", async () => {
    let finish!: () => void;
    const slow = new Promise<void>((resolve) => (finish = resolve));
    const webhooks = make().on("invoice.paid", () => slow);
    const delivery = signedEvent();

    const firstPromise = webhooks.handle(delivery);
    const concurrent = await webhooks.handle(delivery);
    expect(concurrent.status).toBe(409);

    finish();
    expect((await firstPromise).status).toBe(200);
    expect((await webhooks.handle(delivery)).body.duplicate).toBe(true);
  });

  test("an abandoned claim can be taken over after the lease", async () => {
    let now = 1_000_000;
    const store = new MemoryStore({ now: () => now });
    const handler = vi.fn();
    const webhooks = make({ store, leaseMs: 1000 }).on("invoice.paid", handler);
    const delivery = signedEvent();

    await store.claim(delivery.id, 1000); // a previous attempt claimed it and crashed
    expect((await webhooks.handle(delivery)).status).toBe(409);

    now += 1001;
    expect((await webhooks.handle(delivery)).status).toBe(200);
    expect(handler).toHaveBeenCalledOnce();
  });

  test("an error in onError doesn't change the 500 response", async () => {
    const webhooks = make({ onError: () => Promise.reject(new Error("logging failed")) }).on("invoice.paid", () => {
      throw new Error("boom");
    });
    expect((await webhooks.handle(signedEvent())).status).toBe(500);
  });

  test("logs through the provided logger", async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const webhooks = make({ logger }).on("invoice.paid", () => {});
    await webhooks.handle(signedEvent());
    await webhooks.handle({ rawBody: "{}", signature: "t=1,v1=bad" });
    expect(logger.info).toHaveBeenCalledWith("stripe-webhook-kit: event processed", expect.any(Object));
    expect(logger.warn).toHaveBeenCalled();
  });
});

describe("types", () => {
  test("handlers receive the exact Stripe event type", () => {
    const webhooks = make();
    webhooks.on("invoice.paid", (event) => {
      const invoice: Stripe.Invoice = event.data.object;
      void invoice;
    });
    webhooks.on("checkout.session.completed", (event) => {
      const session: Stripe.Checkout.Session = event.data.object;
      void session;
    });
    webhooks.on("customer.subscription.deleted", (event) => {
      const subscription: Stripe.Subscription = event.data.object;
      void subscription;
    });
    webhooks.on("invoice.paid", (event) => {
      // @ts-expect-error: an invoice event's object is an Invoice, not a Checkout Session
      const wrong: Stripe.Checkout.Session = event.data.object;
      void wrong;
    });
    // @ts-expect-error: not a Stripe event type
    webhooks.on("invoice.paidd", () => {});
    expect(true).toBe(true);
  });
});
