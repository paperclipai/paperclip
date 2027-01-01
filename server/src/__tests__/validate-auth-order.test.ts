import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { errorHandler } from "../middleware/error-handler.js";
import { validate, validateIssueMutationBody } from "../middleware/validate.js";
import { createPluginWebhookRateLimiter } from "../routes/plugin-webhook-rate-limit.js";

describe("validate middleware auth ordering", () => {
  it("rejects unauthenticated requests with 401 before invoking schema.parse", async () => {
    const parseSpy = vi.fn((body: unknown) => z.object({ name: z.string() }).parse(body));
    const schema = { parse: parseSpy } as unknown as z.ZodSchema;

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "none", source: "none" };
      next();
    });
    app.post("/protected", validate(schema), (_req, res) => res.json({ ok: true }));
    app.post("/protected-issue", validateIssueMutationBody(schema), (_req, res) => res.json({ ok: true }));
    app.post("/public", validate(schema, { allowUnauthenticated: true }), (req, res) => res.json(req.body));
    app.use(errorHandler);

    const protectedRes = await request(app).post("/protected").send({ invalid: true });
    expect(protectedRes.status).toBe(401);
    expect(parseSpy).not.toHaveBeenCalled();

    const protectedIssueRes = await request(app).post("/protected-issue").send({ invalid: true });
    expect(protectedIssueRes.status).toBe(401);
    expect(parseSpy).not.toHaveBeenCalled();

    const publicRes = await request(app).post("/public").send({ name: "hello" });
    expect(publicRes.status).toBe(200);
    expect(publicRes.body).toEqual({ name: "hello" });
    expect(parseSpy).toHaveBeenCalledTimes(1);
  });

  it("allows authenticated callers and unit-test routers without actorMiddleware to reach schema.parse", async () => {
    const schema = z.object({ name: z.string().min(1) });
    const app = express();
    app.use(express.json());
    app.post("/no-actor", validate(schema), (req, res) => res.json(req.body));
    app.post(
      "/board",
      (req, _res, next) => {
        req.actor = { type: "board", userId: "user-1", source: "session", companyIds: [] };
        next();
      },
      validate(schema),
      (req, res) => res.json(req.body),
    );
    app.use(errorHandler);

    expect((await request(app).post("/no-actor").send({ name: "ok" })).status).toBe(200);
    expect((await request(app).post("/board").send({ name: "" })).status).toBe(400);
    expect((await request(app).post("/board").send({ name: "ok" })).status).toBe(200);
  });
});

describe("createPluginWebhookRateLimiter", () => {
  it("bounds tracked keys and enforces per-key request windows", () => {
    let clock = 1_000;
    const limiter = createPluginWebhookRateLimiter({
      maxRequests: 2,
      windowMs: 10_000,
      maxTrackedKeys: 2,
      now: () => clock,
    });

    expect(limiter.consume("p:h:1.1.1.1")).toEqual({ allowed: true });
    expect(limiter.consume("p:h:1.1.1.1")).toEqual({ allowed: true });
    expect(limiter.consume("p:h:1.1.1.1")).toEqual({ allowed: false, retryAfterSeconds: 10 });

    // Filling past maxTrackedKeys evicts oldest entries without unbounded growth
    expect(limiter.consume("p:h:2.2.2.2")).toEqual({ allowed: true });
    expect(limiter.consume("p:h:3.3.3.3")).toEqual({ allowed: true });

    // Advancing past window resets counters
    clock += 10_000;
    expect(limiter.consume("p:h:2.2.2.2")).toEqual({ allowed: true });
  });
});
