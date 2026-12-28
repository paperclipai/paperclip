import type { Express, Request, Response } from "express";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  FIRE_ROUTE_PATH,
  fireRateLimiter,
  loadFireRateLimitConfig,
  type FireRateLimiterMiddleware,
} from "../middleware/fire-rate-limit.js";
import { logger } from "../middleware/logger.js";

type TestEnv = Record<string, string | undefined>;

// Generous ip/global budgets so per-publicId or per-key tests do not trip
// shared buckets incidentally; each test narrows only what it exercises.
const BASE_ENV: TestEnv = {
  FIRE_RATE_LIMIT_PUBLICID_BURST: "20",
  FIRE_RATE_LIMIT_PUBLICID_REFILL_PER_HOUR: "60",
  FIRE_RATE_LIMIT_IP_BURST: "500",
  FIRE_RATE_LIMIT_IP_REFILL_PER_HOUR: "300",
  FIRE_RATE_LIMIT_KEY_BURST: "30",
  FIRE_RATE_LIMIT_KEY_REFILL_PER_HOUR: "120",
  FIRE_RATE_LIMIT_GLOBAL_BURST: "500",
  FIRE_RATE_LIMIT_GLOBAL_REFILL_PER_HOUR: "3600",
  FIRE_RATE_LIMIT_MAX_BUCKETS: "10000",
  FIRE_RATE_LIMIT_429_LOG_SAMPLE_N: "50",
};

function limiterEnv(overrides: TestEnv = {}): TestEnv {
  return { ...BASE_ENV, ...overrides };
}

function fireUrl(publicId?: string): string {
  const id = publicId ?? "trigger-1";
  return `/api/routine-triggers/public/${encodeURIComponent(id)}/fire`;
}

function fire(app: Express, opts: { publicId?: string; authorization?: string; xff?: string } = {}) {
  const test = request(app).post(fireUrl(opts.publicId));
  if (opts.authorization) test.set("Authorization", opts.authorization);
  if (opts.xff) test.set("X-Forwarded-For", opts.xff);
  return test;
}

/** Mounts the limiter exactly as the fire route will (limiter first, then handler). */
function buildApp(limiter: FireRateLimiterMiddleware, trustProxy = false): Express {
  const app = express();
  if (trustProxy) app.set("trust proxy", true);
  const router = express.Router();
  router.post(FIRE_ROUTE_PATH, limiter, (_req: Request, res: Response) => {
    res.status(202).json({ ok: true });
  });
  app.use(router);
  // Minimal mirror of the production HttpError envelope so tests can assert
  // the 429 details contract. Declared with 4 params on purpose: Express
  // recognizes error middleware by function arity.
  const errorHandler: express.ErrorRequestHandler = (err, _req, res, _next) => {
    const httpError = err as { status?: number; message?: string; details?: unknown };
    res.status(httpError.status ?? 500).json({ error: httpError.message ?? "internal error", details: httpError.details ?? null });
  };
  app.use(errorHandler);
  return app;
}

/**
 * Direct harness for limiter-internal behavior (req.ip normalization, throw
 * interception) without an HTTP round trip.
 */
function callLimiter(
  limiter: FireRateLimiterMiddleware,
  opts: { ip?: string; publicId?: string; authorization?: string } = {},
): { nextCalled: boolean; headers: Record<string, string>; thrown: unknown } {
  const req = {
    params: { publicId: opts.publicId ?? "trigger-1" },
    ip: opts.ip ?? "127.0.0.1",
    header: (name: string) => (name.toLowerCase() === "authorization" ? opts.authorization : undefined),
    headers: opts.authorization ? { authorization: opts.authorization } : {},
  } as unknown as Request;
  const headers: Record<string, string> = {};
  const res = { setHeader: (k: string, v: string) => { headers[k] = v; } } as unknown as Response;
  const next = vi.fn();
  let thrown: unknown;
  try {
    limiter(req, res, next);
  } catch (error) {
    thrown = error;
  }
  return { nextCalled: next.mock.calls.length > 0, headers, thrown };
}

describe("loadFireRateLimitConfig (T5)", () => {
  it("defaults match the reviewed spec table", () => {
    expect(loadFireRateLimitConfig({})).toEqual({
      publicIdBurst: 20,
      publicIdRefillPerHour: 60,
      ipBurst: 60,
      ipRefillPerHour: 300,
      keyBurst: 30,
      keyRefillPerHour: 120,
      globalBurst: 2000,
      globalRefillPerHour: 3600,
      maxBuckets: 10000,
      logSampleN: 50,
      disabled: false,
    });
  });

  it("explicit values override defaults", () => {
    expect(
      loadFireRateLimitConfig({ FIRE_RATE_LIMIT_GLOBAL_BURST: "5", FIRE_RATE_LIMIT_IP_BURST: "7" }),
    ).toMatchObject({ globalBurst: 5, ipBurst: 7 });
  });

  it.each(["abc", "0", "-1", "01", "1.5", "2 2", "+2", " 20"])("invalid value %j throws at startup", (raw) => {
    expect(() => loadFireRateLimitConfig({ FIRE_RATE_LIMIT_PUBLICID_BURST: raw })).toThrow(
      /FIRE_RATE_LIMIT_PUBLICID_BURST: invalid value/,
    );
  });

  it.each(["unset-ish", "true", "2"])("FIRE_RATE_LIMIT_DISABLED only accepts 1 (got %j) — invalid throws", (raw) => {
    expect(() => loadFireRateLimitConfig({ FIRE_RATE_LIMIT_DISABLED: raw })).toThrow(/FIRE_RATE_LIMIT_DISABLED: invalid value/);
  });

  it("FIRE_RATE_LIMIT_DISABLED unset/empty/0 enables, 1 disables", () => {
    expect(loadFireRateLimitConfig({}).disabled).toBe(false);
    expect(loadFireRateLimitConfig({ FIRE_RATE_LIMIT_DISABLED: "" }).disabled).toBe(false);
    expect(loadFireRateLimitConfig({ FIRE_RATE_LIMIT_DISABLED: "0" }).disabled).toBe(false);
    expect(loadFireRateLimitConfig({ FIRE_RATE_LIMIT_DISABLED: "1" }).disabled).toBe(true);
  });

  it("invalid numeric vars still throw even when disabled (validation first)", () => {
    const env = { FIRE_RATE_LIMIT_DISABLED: "1", FIRE_RATE_LIMIT_IP_BURST: "abc" };
    expect(() => loadFireRateLimitConfig(env)).toThrow(/FIRE_RATE_LIMIT_IP_BURST/);
  });

  it("a digit string too long for the safe-integer range throws (no Infinity caps/rates)", () => {
    expect(() => loadFireRateLimitConfig({ FIRE_RATE_LIMIT_MAX_BUCKETS: "9".repeat(400) })).toThrow(
      /FIRE_RATE_LIMIT_MAX_BUCKETS: invalid value .* exceeds the supported integer range/,
    );
    expect(() => loadFireRateLimitConfig({ FIRE_RATE_LIMIT_GLOBAL_BURST: "9".repeat(400) })).toThrow(
      /FIRE_RATE_LIMIT_GLOBAL_BURST: invalid value .* exceeds the supported integer range/,
    );
  });

  it.each(["1", "3"])("FIRE_RATE_LIMIT_MAX_BUCKETS below the dimension floor (%j) throws at startup", (raw) => {
    // A cap under the max applicable dimensions (pub, ip, key, global = 4)
    // evicts buckets mid-request, so no limit could ever trip.
    expect(() => loadFireRateLimitConfig({ FIRE_RATE_LIMIT_MAX_BUCKETS: raw })).toThrow(
      new RegExp(`FIRE_RATE_LIMIT_MAX_BUCKETS: ${raw} is below the minimum of 4`),
    );
  });

  it("FIRE_RATE_LIMIT_MAX_BUCKETS at the floor (4) is accepted", () => {
    expect(loadFireRateLimitConfig({ FIRE_RATE_LIMIT_MAX_BUCKETS: "4" }).maxBuckets).toBe(4);
  });
});

describe("token bucket (T1)", () => {
  let nowMs = 0;
  let limiter: FireRateLimiterMiddleware;

  beforeEach(() => {
    nowMs = 0;
  });

  afterEach(() => {
    limiter?.stop();
  });

  it("admits burst capacity, 429s the next, names the dimension without counts", async () => {
    limiter = fireRateLimiter({
      env: limiterEnv({ FIRE_RATE_LIMIT_PUBLICID_BURST: "2" }),
      now: () => nowMs,
      sweepIntervalMs: 0,
    });
    const app = buildApp(limiter);
    await fire(app).expect(202);
    await fire(app).expect(202);
    const res = await fire(app).expect(429);
    // Longest wait among empty dimensions: per-publicId refill 60/h -> ceil(3600/60) = 60s.
    expect(res.headers["retry-after"]).toBe("60");
    expect(res.body.details).toEqual({ reason: "rate_limited", dimension: "publicId" });
    expect(res.headers["retry-after"]).toMatch(/^\d+$/);
    expect(Number(res.headers["retry-after"])).toBeGreaterThanOrEqual(1);
  });

  it("admits again after a simulated refill (continuous token accrual)", async () => {
    limiter = fireRateLimiter({
      env: limiterEnv({
        FIRE_RATE_LIMIT_PUBLICID_BURST: "1",
        FIRE_RATE_LIMIT_PUBLICID_REFILL_PER_HOUR: "3600", // 1 token per second
      }),
      now: () => nowMs,
      sweepIntervalMs: 0,
    });
    const app = buildApp(limiter);
    await fire(app).expect(202); // drains the bucket at t=0
    nowMs = 500;
    await fire(app).expect(429); // only half a token accrued
    nowMs = 1000;
    await fire(app).expect(202); // one full token accrued
  });

  it("dimensions are independent: per-key trips while per-publicId still admits", async () => {
    limiter = fireRateLimiter(
      { env: limiterEnv({ FIRE_RATE_LIMIT_KEY_BURST: "1" }), now: () => nowMs, sweepIntervalMs: 0 },
    );
    const app = buildApp(limiter);
    await fire(app, { authorization: "Bearer token-a" }).expect(202);
    await fire(app, { authorization: "Bearer token-a" }).expect(429);
    const res = await fire(app, { authorization: "Bearer token-b" }).expect(202);
    expect(res.body.ok).toBe(true);
  });

  it("Retry-After is the longest wait when several dimensions are empty", async () => {
    // pub refills 1 token/60s, key 1/30s, ip 1/1s — the first request drains
    // all three; the request needs a token in every dimension, so the honest
    // Retry-After is the publicId wait (60s), not the shortest (1s).
    limiter = fireRateLimiter({
      env: limiterEnv({
        FIRE_RATE_LIMIT_PUBLICID_BURST: "1",
        FIRE_RATE_LIMIT_PUBLICID_REFILL_PER_HOUR: "60",
        FIRE_RATE_LIMIT_KEY_BURST: "1",
        FIRE_RATE_LIMIT_KEY_REFILL_PER_HOUR: "120",
        FIRE_RATE_LIMIT_IP_REFILL_PER_HOUR: "3600",
      }),
      sweepIntervalMs: 0,
    });
    const app = buildApp(limiter);
    await fire(app, { authorization: "Bearer tok" }).expect(202);
    const res = await fire(app, { authorization: "Bearer tok" }).expect(429);
    expect(res.headers["retry-after"]).toBe("60");
    expect(res.body.details).toEqual({ reason: "rate_limited", dimension: "publicId" });
  });

  it("raw bearer tokens never appear in store keys — hash only", async () => {
    limiter = fireRateLimiter({ env: limiterEnv(), now: () => nowMs, sweepIntervalMs: 0 });
    const app = buildApp(limiter);
    await fire(app, { authorization: "Bearer super-secret-raw-token" }).expect(202);
    await fire(app).expect(202);
    const keys = [...limiter.store.keys()];
    expect(keys.some((k) => k.includes("super-secret-raw-token"))).toBe(false);
    expect(keys.filter((k) => k.startsWith("key:"))).toEqual([
      expect.stringMatching(/^key:[0-9a-f]{16}$/),
    ]);
  });

  it("normalizes ::ffff:-mapped IPv6 peers onto the IPv4 bucket", () => {
    limiter = fireRateLimiter({ env: limiterEnv(), now: () => nowMs, sweepIntervalMs: 0 });
    const a = callLimiter(limiter, { ip: "::ffff:10.0.0.7" });
    const b = callLimiter(limiter, { ip: "10.0.0.7" });
    expect(a.nextCalled).toBe(true);
    expect(b.nextCalled).toBe(true);
    expect([...limiter.store.keys()].filter((k) => k.startsWith("ip:"))).toEqual(["ip:10.0.0.7"]);
  });
});

describe("dimensions (T3)", () => {
  let limiter: FireRateLimiterMiddleware;

  afterEach(() => {
    limiter?.stop();
  });

  it("per-publicId exhausted -> different publicId from the same IP still admitted", async () => {
    limiter = fireRateLimiter(
      { env: limiterEnv({ FIRE_RATE_LIMIT_PUBLICID_BURST: "1" }), sweepIntervalMs: 0 },
    );
    const app = buildApp(limiter);
    await fire(app, { publicId: "trigger-a" }).expect(202);
    await fire(app, { publicId: "trigger-a" }).expect(429);
    await fire(app, { publicId: "trigger-b" }).expect(202);
  });

  it("random-publicId scanning is bounded by the per-IP bucket", async () => {
    limiter = fireRateLimiter({ env: limiterEnv({ FIRE_RATE_LIMIT_IP_BURST: "3" }), sweepIntervalMs: 0 });
    const app = buildApp(limiter);
    for (const id of ["scan-1", "scan-2", "scan-3"]) {
      await fire(app, { publicId: id }).expect(202);
    }
    const res = await fire(app, { publicId: "scan-4" }).expect(429);
    expect(res.body.details).toEqual({ reason: "rate_limited", dimension: "ip" });
    // Admitted scans materialize their pub bucket; the rejected scan-4 leaves
    // no trace — per-IP admission is what bounds the scan.
    expect([...limiter.store.keys()].filter((k) => k.startsWith("pub:"))).toHaveLength(3);
    expect([...limiter.store.keys()].filter((k) => k.startsWith("ip:"))).toHaveLength(1);
  });

  it("V1 pin: with TRUST_PROXY unset, varying X-Forwarded-For lands in one ip: bucket", async () => {
    // The app never sets "trust proxy" — Express's safe default (trust nothing).
    limiter = fireRateLimiter({ env: limiterEnv({ FIRE_RATE_LIMIT_IP_BURST: "2" }), sweepIntervalMs: 0 });
    const app = buildApp(limiter, false);
    expect(app.get("trust proxy")).toBeFalsy();
    await fire(app, { xff: "1.1.1.1" }).expect(202);
    await fire(app, { xff: "2.2.2.2" }).expect(202);
    const res = await fire(app, { xff: "3.3.3.3" }).expect(429);
    expect(res.body.details).toEqual({ reason: "rate_limited", dimension: "ip" });
    // Spoofed headers must not shard the bucket: exactly one ip: bucket exists.
    expect([...limiter.store.keys()].filter((k) => k.startsWith("ip:"))).toHaveLength(1);
  });

  it("V2: distinct publicIds from distinct IPs collectively exhaust the global bucket", async () => {
    limiter = fireRateLimiter(
      { env: limiterEnv({ FIRE_RATE_LIMIT_GLOBAL_BURST: "3" }), sweepIntervalMs: 0 },
    );
    // This test needs genuinely distinct client IPs, so it opts into proxy
    // trust for XFF only; the V1 pin above covers the unset posture.
    const app = buildApp(limiter, true);
    for (const i of [1, 2, 3]) {
      await fire(app, { publicId: `leak-${i}`, xff: `10.0.0.${i}` }).expect(202);
    }
    const res = await fire(app, { publicId: "leak-4", xff: "10.0.0.4" }).expect(429);
    expect(res.body.details).toEqual({ reason: "rate_limited", dimension: "global" });
    expect(res.headers["retry-after"]).toBe("1"); // ceil(3600/3600)
    const keys = [...limiter.store.keys()];
    // Only admitted requests materialize buckets: the rejected leak-4 leaves
    // neither a pub: nor an ip: entry behind.
    expect(keys.filter((k) => k.startsWith("pub:"))).toHaveLength(3);
    expect(keys.filter((k) => k.startsWith("ip:"))).toHaveLength(3);
    expect(keys.filter((k) => k.startsWith("global:"))).toEqual([`global:${FIRE_ROUTE_PATH}`]);
  });

  it("a rejected client's retries do not drain the shared global bucket", async () => {
    // All-or-nothing admission: a request that trips its publicId bucket must
    // not spend tokens from any other dimension, or one loud client could
    // 429 unrelated clients by emptying the global allowance via retries.
    limiter = fireRateLimiter({
      env: limiterEnv({ FIRE_RATE_LIMIT_PUBLICID_BURST: "1", FIRE_RATE_LIMIT_GLOBAL_BURST: "5" }),
      now: () => 1_700_000_000_000, // fixed clock: no refill accrual during the test
      sweepIntervalMs: 0,
    });
    const app = buildApp(limiter);
    await fire(app, { publicId: "loud" }).expect(202); // spends pub + ip + global once
    await fire(app, { publicId: "loud" }).expect(429); // publicId trips
    for (let i = 0; i < 10; i++) {
      await fire(app, { publicId: "loud" }).expect(429); // retries must spend nothing
    }
    expect(limiter.store.get(`global:${FIRE_ROUTE_PATH}`)?.tokens).toBe(4);
    // An unrelated client still has its full global allowance available.
    await fire(app, { publicId: "quiet" }).expect(202);
    expect(limiter.store.get(`global:${FIRE_ROUTE_PATH}`)?.tokens).toBe(3);
  });

  it("stays under MAX_BUCKETS with LRU eviction at cap", async () => {
    // 5 distinct pub buckets + 1 shared ip bucket = 6 entries at cap.
    limiter = fireRateLimiter(
      { env: limiterEnv({ FIRE_RATE_LIMIT_MAX_BUCKETS: "6" }), sweepIntervalMs: 0 },
    );
    const app = buildApp(limiter);
    for (const id of ["p1", "p2", "p3", "p4", "p5"]) {
      await fire(app, { publicId: id }).expect(202);
    }
    expect(limiter.store.size).toBe(6);
    // Touch p1 so p2 becomes least-recently-used, then insert p6.
    await fire(app, { publicId: "p1" }).expect(202);
    await fire(app, { publicId: "p6" }).expect(202);
    expect(limiter.store.size).toBeLessThanOrEqual(6);
    expect(limiter.store.has("pub:p2")).toBe(false);
    expect(limiter.store.has("pub:p1")).toBe(true);
    expect(limiter.store.has("pub:p6")).toBe(true);
  });

  it("at the smallest supported cap (4 = one bucket per dimension), limiting still applies", async () => {
    // Caps below 4 are rejected at startup; at exactly 4 a no-bearer request
    // (pub + ip + global buckets) must not thrash evictions — the limit trips.
    limiter = fireRateLimiter({
      env: limiterEnv({ FIRE_RATE_LIMIT_PUBLICID_BURST: "2", FIRE_RATE_LIMIT_MAX_BUCKETS: "4" }),
      sweepIntervalMs: 0,
    });
    const app = buildApp(limiter);
    await fire(app, { publicId: "capped" }).expect(202);
    await fire(app, { publicId: "capped" }).expect(202);
    await fire(app, { publicId: "capped" }).expect(429);
    expect(limiter.store.size).toBeLessThanOrEqual(4);
    expect(limiter.store.has("pub:capped")).toBe(true);
  });

  it("rejected traffic never evicts a depleted bucket — no limit reset via churn", async () => {
    // Greptile follow-up: a rejected request must not create buckets, or a
    // flood of rejected requests with distinct credentials could churn the
    // LRU and hand an evicted client a fresh full-capacity bucket.
    limiter = fireRateLimiter({
      env: limiterEnv({ FIRE_RATE_LIMIT_PUBLICID_BURST: "1", FIRE_RATE_LIMIT_MAX_BUCKETS: "8" }),
      now: () => 1_700_000_000_000, // fixed clock: no refill accrual during the test
      sweepIntervalMs: 0,
    });
    const app = buildApp(limiter);
    await fire(app, { publicId: "victim" }).expect(202); // pub:victim drained to 0
    await fire(app, { publicId: "churn" }).expect(202); // pub:churn drained to 0
    for (let i = 0; i < 20; i++) {
      // Each churn request trips pub:churn before its fresh key:* dimension;
      // the whole request must be traceless — no creation, no spend.
      await fire(app, { publicId: "churn", authorization: `Bearer tok-${i}` }).expect(429);
    }
    const keys = [...limiter.store.keys()];
    expect(keys.filter((k) => k.startsWith("key:"))).toEqual([]);
    expect(limiter.store.size).toBe(4); // pub:victim, pub:churn, ip, global
    expect(limiter.store.has("pub:victim")).toBe(true);
    expect(limiter.store.get("pub:victim")?.tokens).toBe(0);
    // The victim's limit is intact: still rejected, never granted a new bucket.
    await fire(app, { publicId: "victim" }).expect(429);
  });

  it("sweep timer parks while the store is empty and re-arms on traffic", async () => {
    let nowMs = 1_700_000_000_000;
    limiter = fireRateLimiter({ env: limiterEnv(), now: () => nowMs, sweepIntervalMs: 20 });
    const app = buildApp(limiter);
    // Parked before any traffic: an empty store has nothing to evict, so no
    // timer is armed (no indefinite scan of an empty store).
    expect(limiter.sweepPending()).toBe(false);
    await fire(app).expect(202);
    // Armed once buckets exist; the chain sweeps every interval until the
    // store empties again.
    expect(limiter.sweepPending()).toBe(true);
    nowMs += 2 * 3_600_000 + 1; // past the 2x-window idle threshold
    await new Promise((resolve) => setTimeout(resolve, 80)); // real time: chain runs
    expect(limiter.store.size).toBe(0);
    // Parked again — scheduled work was cancelled once the store emptied.
    expect(limiter.sweepPending()).toBe(false);
  });

  it("idle sweep evicts buckets idle for more than 2x window", () => {
    let nowMs = 1_700_000_000_000;
    limiter = fireRateLimiter({ env: limiterEnv(), now: () => nowMs, sweepIntervalMs: 0 });
    callLimiter(limiter, { publicId: "stale" });
    callLimiter(limiter, { publicId: "fresh" });
    // Push both past the idle threshold (2 x 1h), then re-hit only "fresh".
    for (const bucket of limiter.store.values()) bucket.lastHitMs = nowMs - 2 * 3_600_000 - 1;
    callLimiter(limiter, { publicId: "fresh" });
    const evicted = limiter.sweepNow();
    expect(evicted).toBeGreaterThanOrEqual(1);
    expect(limiter.store.has("pub:stale")).toBe(false);
    expect(limiter.store.has("pub:fresh")).toBe(true);
  });
});

describe("sampled journaling (V3)", () => {
  let limiter: FireRateLimiterMiddleware;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    limiter?.stop();
    vi.restoreAllMocks();
  });

  it("first trip per key warns, then every Nth; every WARN carries all five fields", async () => {
    let nowMs = 0;
    limiter = fireRateLimiter({
      env: limiterEnv({ FIRE_RATE_LIMIT_IP_BURST: "1", FIRE_RATE_LIMIT_429_LOG_SAMPLE_N: "3" }),
      now: () => nowMs,
      sweepIntervalMs: 0,
    });
    const app = buildApp(limiter);
    await fire(app).expect(202); // consumes the ip bucket
    for (const _ of [1, 2, 3, 4, 5, 6]) {
      await fire(app).expect(429);
    }
    // Trips at counts 1..6: warn on 1 and 3 and 6 (first + every 3rd).
    expect(warnSpy).toHaveBeenCalledTimes(3);
    for (const call of warnSpy.mock.calls) {
      expect(call[0]).toEqual({
        route: FIRE_ROUTE_PATH,
        ip: expect.any(String),
        publicId: "trigger-1",
        keyHash: null,
        dimension: "ip",
      });
    }
  });

  it("a new window per bucket key warns immediately again (window reset)", async () => {
    let nowMs = 0;
    limiter = fireRateLimiter({
      env: limiterEnv({
        FIRE_RATE_LIMIT_IP_BURST: "1",
        FIRE_RATE_LIMIT_IP_REFILL_PER_HOUR: "1", // 1 token per sustained-refill window
        FIRE_RATE_LIMIT_429_LOG_SAMPLE_N: "50",
      }),
      now: () => nowMs,
      sweepIntervalMs: 0,
    });
    const app = buildApp(limiter);
    await fire(app).expect(202); // consumes the ip bucket at t=0
    await fire(app).expect(429); // trip count 1 -> WARN
    await fire(app).expect(429); // trip count 2 -> sampled out
    nowMs += 3_600_000 + 1; // next sustained-refill window; ~1 token refills
    await fire(app).expect(202); // first request in the new window consumes the refill
    await fire(app).expect(429); // trips again -> window reset -> count 1 -> WARN
    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy.mock.calls[0][0]).toMatchObject({ dimension: "ip" });
    expect(warnSpy.mock.calls[1][0]).toMatchObject({ dimension: "ip" });
  });
});

describe("disabled escape hatch (T5)", () => {
  let limiter: FireRateLimiterMiddleware;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    limiter?.stop();
    vi.restoreAllMocks();
  });

  it("FIRE_RATE_LIMIT_DISABLED=1 admits everything and logs a startup WARN", async () => {
    limiter = fireRateLimiter({ env: limiterEnv({ FIRE_RATE_LIMIT_DISABLED: "1" }), sweepIntervalMs: 0 });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toMatchObject({ route: FIRE_ROUTE_PATH });
    const app = buildApp(limiter);
    for (const _ of [1, 2, 3]) {
      await fire(app, { publicId: "x" }).expect(202);
    }
    expect(limiter.store.size).toBe(0);
  });
});

describe("fail-open wrapper (V5 / T7)", () => {
  let limiter: FireRateLimiterMiddleware;
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    limiter?.stop();
    vi.restoreAllMocks();
  });

  it("internal error admits the request and journals ERROR unsampled", async () => {
    limiter = fireRateLimiter({
      env: limiterEnv({ FIRE_RATE_LIMIT_PUBLICID_BURST: "1" }),
      injectFailure: (phase) => {
        if (phase === "admit") throw new Error("boom");
      },
      sweepIntervalMs: 0,
    });
    // Two requests, both fail-open: ERROR is unsampled — one entry per request.
    expect(callLimiter(limiter).nextCalled).toBe(true);
    expect(callLimiter(limiter).nextCalled).toBe(true);
    expect(errorSpy).toHaveBeenCalledTimes(2);
    expect(errorSpy.mock.calls[0][0]).toMatchObject({
      route: FIRE_ROUTE_PATH,
      publicId: "trigger-1",
      dimension: null,
      error: "boom",
    });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("fail-open is per-request, never latched: limiting resumes normally", () => {
    let fail = true;
    limiter = fireRateLimiter({
      env: limiterEnv({ FIRE_RATE_LIMIT_PUBLICID_BURST: "1" }),
      injectFailure: (phase) => {
        if (fail && phase === "admit") throw new Error("boom");
      },
      sweepIntervalMs: 0,
    });
    expect(callLimiter(limiter).nextCalled).toBe(true); // fail-open admit
    fail = false;
    expect(callLimiter(limiter).nextCalled).toBe(true); // consumes the burst
    const tripped = callLimiter(limiter);
    expect(tripped.nextCalled).toBe(false); // limiting works again
    expect(tripped.thrown).toMatchObject({ status: 429, details: { dimension: "publicId" } });
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it("wrapper never swallows the tripped path: saturated bucket still 429s", () => {
    limiter = fireRateLimiter({
      env: limiterEnv({ FIRE_RATE_LIMIT_PUBLICID_BURST: "1" }),
      injectFailure: (phase) => {
        if (phase === "journal") throw new Error("journal boom");
      },
      sweepIntervalMs: 0,
    });
    expect(callLimiter(limiter).nextCalled).toBe(true); // drains the bucket
    const tripped = callLimiter(limiter);
    expect(tripped.nextCalled).toBe(false); // NOT admitted via fail-open
    expect(tripped.thrown).toMatchObject({ status: 429, details: { reason: "rate_limited", dimension: "publicId" } });
    expect(tripped.headers["Retry-After"]).toBe("60");
    expect(errorSpy).not.toHaveBeenCalled(); // no fail-open journal on the tripped path
  });

  it("admit-phase failure admits even a saturated bucket without latching", () => {
    let fail = false;
    limiter = fireRateLimiter({
      env: limiterEnv({ FIRE_RATE_LIMIT_PUBLICID_BURST: "1" }),
      injectFailure: (phase) => {
        if (fail && phase === "admit") throw new Error("boom");
      },
      sweepIntervalMs: 0,
    });
    expect(callLimiter(limiter).nextCalled).toBe(true); // normal admit, bucket drained
    fail = true;
    expect(callLimiter(limiter).nextCalled).toBe(true); // fail-open beats saturation
    fail = false;
    const tripped = callLimiter(limiter);
    expect(tripped.thrown).toMatchObject({ status: 429 }); // limiter still active
  });
});
