import { EventEmitter } from "node:events";
import { describe, expect, test, vi } from "vitest";
import express from "express";
import request from "supertest";
import { BODY_ALREADY_PARSED, MemoryStore, StripeWebhooks, expressHandler, fetchHandler } from "../src/index.js";
import { SECRET, signedEvent, stripe } from "./helpers.js";

const webhooksWith = (handler = vi.fn()) => ({
  handler,
  webhooks: new StripeWebhooks({ stripe, secret: SECRET }).on("invoice.paid", handler),
});

describe("expressHandler", () => {
  test("works without any body parser (reads the raw body itself)", async () => {
    const { webhooks, handler } = webhooksWith();
    const app = express();
    app.post("/webhooks/stripe", expressHandler(webhooks));
    const { rawBody, signature } = signedEvent();

    const res = await request(app)
      .post("/webhooks/stripe")
      .set("content-type", "application/json")
      .set("stripe-signature", signature)
      .send(rawBody);

    expect(res.status).toBe(200);
    expect(res.body.received).toBe(true);
    expect(handler).toHaveBeenCalledOnce();
  });

  test("works behind express.raw()", async () => {
    const { webhooks } = webhooksWith();
    const app = express();
    app.post("/webhooks/stripe", express.raw({ type: "application/json" }), expressHandler(webhooks));
    const { rawBody, signature } = signedEvent();
    const res = await request(app).post("/webhooks/stripe").set("content-type", "application/json").set("stripe-signature", signature).send(rawBody);
    expect(res.status).toBe(200);
  });

  test("explains the problem when express.json() already parsed the body", async () => {
    const { webhooks } = webhooksWith();
    const app = express();
    app.use(express.json());
    app.post("/webhooks/stripe", expressHandler(webhooks));
    app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(500).json({ message: error.message });
    });
    const { rawBody, signature } = signedEvent();
    const res = await request(app).post("/webhooks/stripe").set("content-type", "application/json").set("stripe-signature", signature).send(rawBody);
    expect(res.status).toBe(500);
    expect(res.body.message).toBe(BODY_ALREADY_PARSED);
  });

  test("passes errors from processing (e.g. the store is down) to next()", async () => {
    const store = new MemoryStore();
    store.claim = async () => {
      throw new Error("store down");
    };
    const webhooks = new StripeWebhooks({ stripe, secret: SECRET, store });
    const app = express();
    app.post("/webhooks/stripe", expressHandler(webhooks));
    app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(503).json({ message: error.message });
    });
    const { rawBody, signature } = signedEvent();
    const res = await request(app).post("/webhooks/stripe").set("stripe-signature", signature).send(rawBody);
    expect(res.status).toBe(503);
    expect(res.body.message).toBe("store down");
  });

  test("returns 400 for a bad signature", async () => {
    const { webhooks } = webhooksWith();
    const app = express();
    app.post("/webhooks/stripe", expressHandler(webhooks));
    const res = await request(app).post("/webhooks/stripe").set("stripe-signature", "t=1,v1=bad").send("{}");
    expect(res.status).toBe(400);
  });
});

describe("fetchHandler", () => {
  test("handles a standard Request and returns a Response", async () => {
    const { webhooks, handler } = webhooksWith();
    const { rawBody, signature } = signedEvent();
    const response = await fetchHandler(webhooks)(
      new Request("https://example.com/api/webhooks/stripe", {
        method: "POST",
        headers: { "stripe-signature": signature, "content-type": "application/json" },
        body: rawBody,
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(((await response.json()) as { received: boolean }).received).toBe(true);
    expect(handler).toHaveBeenCalledOnce();
  });

  test("returns 400 without a signature", async () => {
    const { webhooks } = webhooksWith();
    const response = await fetchHandler(webhooks)(new Request("https://example.com/hook", { method: "POST", body: "{}" }));
    expect(response.status).toBe(400);
  });

  test("returns 413 for a body over maxBodyBytes, from its Content-Length", async () => {
    const { webhooks, handler } = webhooksWith();
    const { rawBody, signature } = signedEvent();
    const response = await fetchHandler(webhooks, { maxBodyBytes: 100 })(
      new Request("https://example.com/hook", { method: "POST", headers: { "stripe-signature": signature }, body: rawBody }),
    );
    expect(response.status).toBe(413);
    expect(handler).not.toHaveBeenCalled();
  });

  test("returns 413 for a streamed body that goes over maxBodyBytes", async () => {
    const { webhooks, handler } = webhooksWith();
    const { signature } = signedEvent();
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        if (sent > 1000) controller.close(); // never reached: reading stops at the limit
        else controller.enqueue(new Uint8Array(64));
      },
    });
    const response = await fetchHandler(webhooks, { maxBodyBytes: 1000 })(
      new Request("https://example.com/hook", {
        method: "POST",
        headers: { "stripe-signature": signature },
        body,
        duplex: "half",
      } as RequestInit),
    );
    expect(response.status).toBe(413);
    expect(sent).toBeLessThan(30);
    expect(handler).not.toHaveBeenCalled();
  });

  test("returns a 500 without details when processing fails, and passes the error to onError", async () => {
    const storeDown = new Error("connection refused 10.0.0.5:6379");
    const store = new MemoryStore();
    store.claim = async () => {
      throw storeDown;
    };
    const webhooks = new StripeWebhooks({ stripe, secret: SECRET, store });
    const onError = vi.fn();
    const { rawBody, signature } = signedEvent();
    const send = (options?: Parameters<typeof fetchHandler>[1]) =>
      fetchHandler(webhooks, options)(
        new Request("https://example.com/hook", { method: "POST", headers: { "stripe-signature": signature }, body: rawBody }),
      );

    const response = await send({ onError });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ received: false, error: "Internal error" });
    expect(onError).toHaveBeenCalledWith(storeDown);

    expect((await send()).status).toBe(500); // without onError
    const failingOnError = () => {
      throw new Error("logger broken");
    };
    expect((await send({ onError: failingOnError })).status).toBe(500);
  });

  test("accepts a body exactly at the limit", async () => {
    const { webhooks } = webhooksWith();
    const { rawBody, signature } = signedEvent();
    const size = new TextEncoder().encode(rawBody).byteLength;
    const response = await fetchHandler(webhooks, { maxBodyBytes: size })(
      new Request("https://example.com/hook", { method: "POST", headers: { "stripe-signature": signature }, body: rawBody }),
    );
    expect(response.status).toBe(200);
  });
});

describe("body size limit", () => {
  test("expressHandler returns 413 for a body over maxBodyBytes", async () => {
    const { webhooks, handler } = webhooksWith();
    const app = express();
    app.post("/webhooks/stripe", expressHandler(webhooks, { maxBodyBytes: 100 }));
    const { rawBody, signature } = signedEvent();
    const res = await request(app).post("/webhooks/stripe").set("stripe-signature", signature).send(rawBody);
    expect(res.status).toBe(413);
    expect(res.body).toEqual({ received: false, error: "Request body is larger than 100 bytes" });
    expect(handler).not.toHaveBeenCalled();
  });

  test("expressHandler stops keeping a body without Content-Length once it is over the limit", async () => {
    const { webhooks, handler } = webhooksWith();
    const req = new EventEmitter() as EventEmitter & { headers: Record<string, string> };
    req.headers = { "stripe-signature": "t=1,v1=x" };
    const res = { statusCode: 0, body: undefined as unknown, status(code: number) { this.statusCode = code; return this; }, json(body: unknown) { this.body = body; } };
    const next = vi.fn();

    const done = expressHandler(webhooks, { maxBodyBytes: 1000 })(req as never, res, next);
    for (let i = 0; i < 20; i += 1) req.emit("data", Buffer.alloc(100)); // 2000 bytes, no Content-Length
    req.emit("end");
    await done;

    expect(res.statusCode).toBe(413);
    expect(next).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  test("the default limit is 1 MiB, and invalid limits are refused", async () => {
    const { webhooks } = webhooksWith();
    const app = express();
    app.post("/webhooks/stripe", expressHandler(webhooks));
    const res = await request(app).post("/webhooks/stripe").set("stripe-signature", "t=1,v1=x").send("x".repeat(1024 * 1024 + 1));
    expect(res.status).toBe(413);

    for (const maxBodyBytes of [0, -1, 1.5, Number.NaN]) {
      expect(() => expressHandler(webhooks, { maxBodyBytes })).toThrow(/maxBodyBytes/);
      expect(() => fetchHandler(webhooks, { maxBodyBytes })).toThrow(/maxBodyBytes/);
    }
  });
});
