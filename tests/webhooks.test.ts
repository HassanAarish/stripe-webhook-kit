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

  test("refuses a toleranceSeconds that would turn off replay protection", () => {
    for (const toleranceSeconds of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => make({ toleranceSeconds })).toThrow(/toleranceSeconds/);
    }
    expect(() => make({ toleranceSeconds: 0.5 })).not.toThrow();
  });

  test("refuses a leaseMs that isn't a positive whole number", () => {
    for (const leaseMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => make({ leaseMs })).toThrow(/leaseMs/);
    }
    expect(() => make({ leaseMs: 1 })).not.toThrow();
  });

  test("errors other than a bad signature are thrown, not reported as an invalid signature", async () => {
    const noCrypto = new Error("SubtleCrypto is not available");
    const brokenStripe = {
      webhooks: {
        constructEventAsync: async () => {
          throw noCrypto;
        },
      },
    } as unknown as Stripe;
    const { rawBody, signature } = signedEvent();
    await expect(make({ stripe: brokenStripe }).handle({ rawBody, signature })).rejects.toBe(noCrypto);
  });

  test("recognises a signature error by its type, from any copy of stripe", async () => {
    const tries: string[] = [];
    const otherCopy = {
      webhooks: {
        constructEventAsync: async (_payload: unknown, _header: unknown, secret: string) => {
          tries.push(secret);
          throw Object.assign(new Error("No signatures found"), { type: "StripeSignatureVerificationError" });
        },
      },
    } as unknown as Stripe;
    const result = await make({ stripe: otherCopy, secret: [SECRET, OTHER_SECRET] }).handle(signedEvent());
    expect(result).toEqual({ status: 400, body: { received: false, error: "Invalid signature" } });
    expect(tries).toEqual([SECRET, OTHER_SECRET]);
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

describe("claims held by slow handlers", () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  test("a handler slower than the lease keeps its claim, so a retry doesn't run it twice", async () => {
    let calls = 0;
    const webhooks = make({ leaseMs: 90 }).on("invoice.paid", async () => {
      calls += 1;
      await sleep(300);
    });
    const delivery = signedEvent();

    const first = webhooks.handle(delivery);
    await sleep(200); // well past the 90 ms lease: without renewal the retry would claim it
    expect((await webhooks.handle(delivery)).status).toBe(409);
    expect((await first).status).toBe(200);
    expect(calls).toBe(1);
  });

  test("a failed attempt releases only its own claim", async () => {
    const store = new MemoryStore();
    const release = vi.spyOn(store, "release");
    const claim = vi.spyOn(store, "claim");
    const webhooks = make({ store }).on("invoice.paid", () => {
      throw new Error("boom");
    });
    await webhooks.handle(signedEvent());
    const token = claim.mock.calls[0]?.[2];
    expect(token).toEqual(expect.any(String));
    expect(release).toHaveBeenCalledWith(expect.any(String), token);
  });

  test("stops renewing and warns when the claim was lost", async () => {
    const logger = { warn: vi.fn() };
    const store = new MemoryStore();
    store.renew = async () => false;
    const webhooks = make({ store, logger, leaseMs: 30 }).on("invoice.paid", () => sleep(120));
    expect((await webhooks.handle(signedEvent())).status).toBe(200);
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledWith("stripe-webhook-kit: lost the claim on an event while its handlers ran", expect.any(Object));
  });

  test("works with stores that have no renew method", async () => {
    const memory = new MemoryStore();
    const store = {
      claim: (id: string, leaseMs: number) => memory.claim(id, leaseMs),
      complete: (id: string) => memory.complete(id),
      release: (id: string) => memory.release(id),
    };
    const webhooks = make({ store, leaseMs: 30 }).on("invoice.paid", () => sleep(60));
    const delivery = signedEvent();
    expect((await webhooks.handle(delivery)).status).toBe(200);
    expect((await webhooks.handle(delivery)).body.duplicate).toBe(true);
  });
});

describe("recording a processed event fails", () => {
  test("still answers 200, so Stripe doesn't deliver it again and run the handlers twice", async () => {
    const logger = { info: vi.fn(), error: vi.fn() };
    const store = new MemoryStore();
    store.complete = async () => {
      throw new Error("redis connection lost");
    };
    const handler = vi.fn();
    const webhooks = make({ store, logger }).on("invoice.paid", handler);
    const delivery = signedEvent();

    const result = await webhooks.handle(delivery);
    expect(result).toEqual({ status: 200, body: { received: true, eventId: delivery.id, type: "invoice.paid" } });
    expect(handler).toHaveBeenCalledOnce();
    expect(logger.error).toHaveBeenCalledWith(
      "stripe-webhook-kit: event processed, but recording it in the store failed",
      expect.objectContaining({ eventId: delivery.id, error: "redis connection lost" }),
    );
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
