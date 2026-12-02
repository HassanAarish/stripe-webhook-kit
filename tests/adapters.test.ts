import { describe, expect, test, vi } from "vitest";
import express from "express";
import request from "supertest";
import { BODY_ALREADY_PARSED, StripeWebhooks, expressHandler, fetchHandler } from "../src/index.js";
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
});
