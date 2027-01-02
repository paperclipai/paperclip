import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb, pluginWebhookDeliveries, plugins } from "@paperclipai/db";
import { pluginRoutes, pluginWebhookJsonbValue } from "../routes/plugins.js";
import { createPluginWebhookRateLimiter } from "../routes/plugin-webhook-rate-limit.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();

describe("pluginWebhookJsonbValue", () => {
  it("drops NUL and replaces unpaired surrogates in keys and values, and keeps everything else", () => {
    expect(pluginWebhookJsonbValue({ "k\u0000ey": ["a\u0000b", { n: "\ud800x\udc00" }], pair: "\ud83d\ude00", n: 1 }))
      .toEqual({ key: ["ab", { n: "\ufffdx\ufffd" }], pair: "\ud83d\ude00", n: 1 });
  });

  it("keeps an escaped backslash before a literal u0000, and returns a clean value unchanged", () => {
    expect(pluginWebhookJsonbValue({ path: "C:\\u0000", both: "\\\u0000" })).toEqual({ path: "C:\\u0000", both: "\\" });
    const clean = { a: "b", c: [1, null] };
    expect(pluginWebhookJsonbValue(clean)).toBe(clean);
  });
});

describe("createPluginWebhookRateLimiter", () => {
  it("caps tracked keys in O(1) by evicting the oldest entry", () => {
    let clock = 1_000;
    const limiter = createPluginWebhookRateLimiter({
      maxRequests: 1,
      windowMs: 60_000,
      maxTrackedKeys: 2,
      now: () => clock,
    });

    expect(limiter.consume("a")).toEqual({ allowed: true });
    clock += 100;
    expect(limiter.consume("b")).toEqual({ allowed: true });
    expect(limiter.consume("b").allowed).toBe(false);

    // Adding a third key evicts the oldest entry ("a") while keeping "b".
    clock += 100;
    expect(limiter.consume("c")).toEqual({ allowed: true });
    expect(limiter.consume("b").allowed).toBe(false);
    expect(limiter.consume("a")).toEqual({ allowed: true });
  });
});

describe.skipIf(!embeddedPostgresSupport.supported)("plugin webhook route: Postgres-invalid Unicode", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const workerCall = vi.fn(async () => undefined);

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-plugin-webhook-unicode-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    workerCall.mockReset();
    workerCall.mockImplementation(async () => undefined);
    await db.delete(pluginWebhookDeliveries);
    await db.delete(plugins);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedPlugin() {
    const id = randomUUID();
    const key = `paperclip.webhook-unicode-test-${id.slice(0, 8)}`;
    await db.insert(plugins).values({
      id,
      pluginKey: key,
      packageName: `@paperclipai/${key}`,
      version: "0.0.1",
      apiVersion: 1,
      categories: ["connector"],
      manifestJson: {
        id: key, apiVersion: 1, version: "0.0.1", displayName: "Webhook test", description: "Test plugin",
        author: "Paperclip", categories: ["connector"], capabilities: ["webhooks.receive"],
        entrypoints: { worker: "./dist/worker.js" },
        webhooks: [{ endpointKey: "hook", displayName: "Hook" }],
      },
      status: "ready",
      installOrder: 1,
    } as never);
    return { id, key };
  }

  function app(
    rateLimit?: { maxRequests?: number; windowMs?: number; maxTrackedKeys?: number },
    clientRateLimit?: { maxRequests?: number; windowMs?: number; maxTrackedKeys?: number },
  ) {
    const a = express();
    a.use(express.json({ verify: (req, _res, buf) => { (req as unknown as { rawBody: Buffer }).rawBody = buf; } }));
    a.use(
      "/api",
      pluginRoutes(db, {} as never, undefined, {
        workerManager: { call: workerCall },
        ...(rateLimit ? { rateLimit } : {}),
        ...(clientRateLimit ? { clientRateLimit } : {}),
      } as never),
    );
    return a;
  }

  it("records a delivery whose body holds NUL and an unpaired surrogate, and passes the body to the worker as sent", async () => {
    const { id } = await seedPlugin();
    const body = '{"text":"a\\u0000b","bad\\u0000key":"\\ud800"}';
    const res = await request(app())
      .post(`/api/plugins/${id}/webhooks/hook`)
      .set("Content-Type", "application/json")
      .send(body);
    expect(res.status).toBe(200);
    expect(workerCall).toHaveBeenCalledTimes(1);
    expect(workerCall.mock.calls[0]).toEqual([id, "handleWebhook", expect.objectContaining({
      rawBody: body,
      parsedBody: { text: "a\u0000b", "bad\u0000key": "\ud800" },
    })]);
    const rows = await db.select().from(pluginWebhookDeliveries);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "success", payload: { text: "ab", badkey: "\ufffd" } });
  });

  it("redacts sensitive headers and caps stored payloads while forwarding raw values to the worker", async () => {
    const { id } = await seedPlugin();
    const expandedNumbers = Array.from({ length: 7000 }, () => 1e9);
    const body = JSON.stringify({ data: expandedNumbers }).replace(/1000000000/g, "1e9");
    expect(Buffer.byteLength(body, "utf-8")).toBeLessThan(64 * 1024);
    const res = await request(app())
      .post(`/api/plugins/${id}/webhooks/hook`)
      .set("Content-Type", "application/json")
      .set("Authorization", "Bearer top-secret")
      .set("X-Hub-Signature-256", "sha256=deadbeef")
      .set("X-Auth", "custom-auth")
      .set("X-Webhook-Key", "webhook-key-value")
      .set("X-Credential", "cred-value")
      .set("X-Custom-Header", "public-value")
      .send(body);
    expect(res.status).toBe(200);
    expect(workerCall).toHaveBeenCalledWith(
      id,
      "handleWebhook",
      expect.objectContaining({
        headers: expect.objectContaining({
          authorization: "Bearer top-secret",
          "x-hub-signature-256": "sha256=deadbeef",
        }),
        rawBody: body,
      }),
    );
    const rows = await db.select().from(pluginWebhookDeliveries);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.headers).toMatchObject({
      authorization: "[Redacted]",
      "x-hub-signature-256": "[Redacted]",
      "x-auth": "[Redacted]",
      "x-webhook-key": "[Redacted]",
      "x-credential": "[Redacted]",
      "x-custom-header": "public-value",
    });
    expect(rows[0]?.payload).toMatchObject({
      _truncated: true,
    });
    expect((rows[0]?.payload as { originalBytes: number }).originalBytes).toBeGreaterThan(64 * 1024);
  });

  it("does not persist delivery rows when handleWebhook rejects an unverified request", async () => {
    const { id } = await seedPlugin();
    workerCall.mockRejectedValueOnce(new Error("Invalid webhook signature"));
    const res = await request(app())
      .post(`/api/plugins/${id}/webhooks/hook`)
      .set("Content-Type", "application/json")
      .send({ event: "forged" });
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ status: "failed", error: "Invalid webhook signature" });
    expect(typeof res.body.deliveryId).toBe("string");
    const rows = await db.select().from(pluginWebhookDeliveries);
    expect(rows).toHaveLength(0);
  });

  it("rate limits excessive webhook traffic across alternate pluginId spellings and blocks path-spray floods before DB work", async () => {
    const { id, key } = await seedPlugin();
    const limitedApp = app({ maxRequests: 2, windowMs: 60_000 }, { maxRequests: 10, windowMs: 60_000 });

    const first = await request(limitedApp)
      .post(`/api/plugins/${id}/webhooks/hook`)
      .set("Content-Type", "application/json")
      .send({ seq: 1 });
    expect(first.status).toBe(200);

    const secondViaUppercaseUuid = await request(limitedApp)
      .post(`/api/plugins/${id.toUpperCase()}/webhooks/hook`)
      .set("Content-Type", "application/json")
      .send({ seq: 2 });
    expect(secondViaUppercaseUuid.status).toBe(200);

    // Same canonical plugin via pluginKey shares the canonical endpoint bucket.
    const thirdViaPluginKey = await request(limitedApp)
      .post(`/api/plugins/${key}/webhooks/hook`)
      .set("Content-Type", "application/json")
      .send({ seq: 3 });
    expect(thirdViaPluginKey.status).toBe(429);
    expect(Number(thirdViaPluginKey.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect(workerCall).toHaveBeenCalledTimes(2);
    const rows = await db.select().from(pluginWebhookDeliveries);
    expect(rows).toHaveLength(2);

    // Varying unknown pluginId / endpointKey paths still hit the pre-DB per-IP cap.
    const ipLimitedApp = app({ maxRequests: 10, windowMs: 60_000 }, { maxRequests: 2, windowMs: 60_000 });
    const selectSpy = vi.spyOn(db, "select");
    try {
      const spray1 = await request(ipLimitedApp).post("/api/plugins/unknown-a/webhooks/hook-1").send({});
      expect(spray1.status).toBe(404);
      expect(selectSpy).toHaveBeenCalled();

      const spray2 = await request(ipLimitedApp).post("/api/plugins/unknown-b/webhooks/hook-2").send({});
      expect(spray2.status).toBe(404);

      selectSpy.mockClear();
      const spray3 = await request(ipLimitedApp).post("/api/plugins/unknown-c/webhooks/hook-3").send({});
      expect(spray3.status).toBe(429);
      expect(selectSpy).not.toHaveBeenCalled();
    } finally {
      selectSpy.mockRestore();
    }
  });
});
