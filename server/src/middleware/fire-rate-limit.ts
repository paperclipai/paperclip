import { createHash } from "node:crypto";

import type { NextFunction, Request, RequestHandler, Response } from "express";

import { tooManyRequests } from "../errors.js";
import { logger } from "./logger.js";

/**
 * Token-bucket rate limiter for the public webhook fire route
 * (`POST /api/routine-triggers/public/:publicId/fire`).
 *
 * Mounted ahead of the route handler (`router.post(path, fireRateLimiter(),
 * handler)`), it counts every HTTP attempt — accepted, rejected, malformed,
 * unknown-publicId — before any syntactic validation. A 429 is a new
 * pre-classification outcome: it writes nothing to the database (no
 * `activity_log` row, no trigger update) and changes nothing about how
 * admitted requests are classified or woken.
 *
 * Four independent dimensions, each a token bucket with a burst capacity and
 * a sustained refill in tokens per hour. A request is admitted only if every
 * applicable dimension has a token; the tripped dimension is named in the 429
 * details and no counts leak. Admission is all-or-nothing: every bucket is
 * checked first and tokens are only spent when all dimensions admit, so a
 * rejected client's retries cannot drain the shared (global) allowance for
 * everyone else. A rejected request also never creates a bucket: untouched
 * keys evaluate as full, so a flood of rejected requests with distinct
 * credentials cannot churn the LRU into resetting an evicted client's
 * depleted bucket. The 429 `Retry-After` is the longest per-bucket wait — the
 * request needs a token in every dimension, so the longest wait is the honest
 * one. Per-key mapping for other signing modes (HMAC,
 * GitHub, Fireflies, timestamped-HMAC) is per-trigger, so per-publicId covers
 * them; `signingMode: "none"` makes the publicId itself the credential. The
 * global dimension bounds the route as a whole — aggregate amplification
 * linear in leaked credentials stays under every per-credential limit
 * individually. Bounded memory: an idle sweep every 5 minutes evicts buckets
 * idle for more than 2× the sustained-refill window; the sweep timer parks
 * itself while the store is empty (nothing to evict) and re-arms on the next
 * admitted request, with LRU eviction at `FIRE_RATE_LIMIT_MAX_BUCKETS`.
 *
 * Security notes:
 * - V1 (header-trust discipline): the per-IP dimension keys on `req.ip`, the
 *   socket peer only while `TRUST_PROXY` is unset. Setting `TRUST_PROXY`
 *   makes `req.ip` client-controllable via `X-Forwarded-For`, invalidating
 *   the per-IP dimension and the measured defaults (one fresh header per
 *   request shards the IP bucket). Re-review and re-measure before enabling.
 * - Raw bearer tokens are never stored: the per-key dimension keeps only
 *   `sha256(token)` truncated to 16 hex chars (asserted by tests).
 * - V5 (fail-open): an unexpected limiter-internal error admits the request
 *   and journals at ERROR, unsampled; fail-open is per-request and never
 *   latches. The tripped-bucket path sits outside the fail-open try/catch —
 *   a saturated bucket must 429, never fail-open into admit.
 * - V3 (sampled journaling): every sampled WARN carries
 *   `{route, ip, publicId, keyHash, dimension}` so repeat offenders correlate
 *   across windows; sampling is "first per bucket key per window + every Nth"
 *   with N from `FIRE_RATE_LIMIT_429_LOG_SAMPLE_N` (default 50).
 */

/** Route identity used by the global dimension and the journal fields. */
export const FIRE_ROUTE_PATH = "/api/routine-triggers/public/:publicId/fire";

/**
 * V3: one journaling window is one sustained-refill window per bucket key —
 * the hourly refill cadence. This constant is the single definition used both
 * for journal sampling and for the idle-eviction threshold (2× window).
 */
const SUSTAINED_REFILL_WINDOW_MS = 60 * 60 * 1000;
const IDLE_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const IDLE_EVICTION_WINDOWS = 2;
// Strict positive integer, mirroring the TRUST_PROXY parsing discipline:
// no leading zeros, no whitespace, no sign, no decimals.
const STRICT_POS_INT_RE = /^[1-9]\d*$/;
/** Maximum applicable dimensions per request (publicId, ip, key, global). */
const MAX_DIMENSIONS_PER_REQUEST = 4;

export type FireRateLimitDimension = "publicId" | "ip" | "key" | "global";

export interface FireRateLimitConfig {
  publicIdBurst: number;
  publicIdRefillPerHour: number;
  ipBurst: number;
  ipRefillPerHour: number;
  keyBurst: number;
  keyRefillPerHour: number;
  globalBurst: number;
  globalRefillPerHour: number;
  maxBuckets: number;
  logSampleN: number;
  disabled: boolean;
}

export interface FireRateLimitBucket {
  capacity: number;
  refillPerHour: number;
  tokens: number;
  lastRefillMs: number;
  lastHitMs: number;
  journalWindowId: number;
  journalCount: number;
}

export interface FireRateLimiterOptions {
  /** Env source for config; defaults to `process.env` (tests inject their own). */
  env?: Record<string, string | undefined>;
  /** Route identity for the global dimension and journal field. */
  route?: string;
  /** Injectable clock (ms epoch) for deterministic refill tests. */
  now?: () => number;
  /** Idle-sweep interval in ms; default 5 min, 0 disables the timer. */
  sweepIntervalMs?: number;
  /** Test hook simulating limiter-internal failure (V5). */
  injectFailure?: (phase: "admit" | "journal") => void;
}

export type FireRateLimiterMiddleware = RequestHandler & {
  /** Resolved, validated config. */
  config: FireRateLimitConfig;
  /** Bucket store keyed by dimension key; test/diagnostic introspection only. */
  store: Map<string, FireRateLimitBucket>;
  /** Run the idle sweep immediately; returns evicted bucket count. */
  sweepNow: () => number;
  /** Whether a sweep timer is currently armed (false = parked: store empty or stopped). */
  sweepPending: () => boolean;
  /** Stop the periodic idle sweep. */
  stop: () => void;
};

function positiveInt(name: string, fallback: number, env: Record<string, string | undefined>): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  // Strict format on the raw value (TRUST_PROXY parsing discipline): no
  // whitespace tolerance — trimming would accept " 20", which the stated
  // format rejects.
  if (!STRICT_POS_INT_RE.test(raw)) {
    throw new Error(`${name}: invalid value ${JSON.stringify(raw)} — expected a positive integer`);
  }
  const value = Number(raw);
  // A very long digit string passes the regex but converts to Infinity: used
  // as a cap it would remove the memory bound, used as a refill it yields NaN
  // token counts. Reject anything outside the safe-integer range.
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${name}: invalid value ${JSON.stringify(raw)} — exceeds the supported integer range`);
  }
  return value;
}

function disabledFlag(env: Record<string, string | undefined>): boolean {
  const raw = env.FIRE_RATE_LIMIT_DISABLED;
  if (raw === undefined || raw === "" || raw === "0") return false;
  if (raw === "1") return true;
  throw new Error(
    `FIRE_RATE_LIMIT_DISABLED: invalid value ${JSON.stringify(raw)} — expected "1" to disable, or unset/""/"0" to enable`,
  );
}

/**
 * Parse and validate the `FIRE_RATE_LIMIT_*` env vars. Every value is a
 * strict positive integer; any invalid value throws (startup validation), so
 * a typo fails fast instead of silently weakening the limiter.
 *
 * Defaults follow the security-reviewed spec: per-publicId 20/60,
 * per-IP 60/300, per-key 30/120, global 2000/3600 (burst / refill per hour),
 * 10k buckets max, journal sampling N=50.
 */
export function loadFireRateLimitConfig(
  env: Record<string, string | undefined> = process.env,
): FireRateLimitConfig {
  const config: FireRateLimitConfig = {
    publicIdBurst: positiveInt("FIRE_RATE_LIMIT_PUBLICID_BURST", 20, env),
    publicIdRefillPerHour: positiveInt("FIRE_RATE_LIMIT_PUBLICID_REFILL_PER_HOUR", 60, env),
    ipBurst: positiveInt("FIRE_RATE_LIMIT_IP_BURST", 60, env),
    ipRefillPerHour: positiveInt("FIRE_RATE_LIMIT_IP_REFILL_PER_HOUR", 300, env),
    keyBurst: positiveInt("FIRE_RATE_LIMIT_KEY_BURST", 30, env),
    keyRefillPerHour: positiveInt("FIRE_RATE_LIMIT_KEY_REFILL_PER_HOUR", 120, env),
    globalBurst: positiveInt("FIRE_RATE_LIMIT_GLOBAL_BURST", 2000, env),
    globalRefillPerHour: positiveInt("FIRE_RATE_LIMIT_GLOBAL_REFILL_PER_HOUR", 3600, env),
    maxBuckets: positiveInt("FIRE_RATE_LIMIT_MAX_BUCKETS", 10000, env),
    logSampleN: positiveInt("FIRE_RATE_LIMIT_429_LOG_SAMPLE_N", 50, env),
    disabled: false,
  };
  // A cap below the maximum applicable dimension count evicts each request's
  // own buckets mid-request: every request then recreates full-capacity
  // buckets and no limit can ever trip (small caps disable the limiter).
  if (config.maxBuckets < MAX_DIMENSIONS_PER_REQUEST) {
    throw new Error(
      `FIRE_RATE_LIMIT_MAX_BUCKETS: ${config.maxBuckets} is below the minimum of ${MAX_DIMENSIONS_PER_REQUEST} (one bucket per dimension) — smaller caps evict buckets mid-request and disable limiting`,
    );
  }
  config.disabled = disabledFlag(env);
  return config;
}

/** `::ffff:127.0.0.1` and `127.0.0.1` are the same peer — keep one bucket. */
function normalizePeerIp(ip: string): string {
  return ip.startsWith("::ffff:") ? ip.slice("::ffff:".length) : ip;
}

/** Hash a bearer token for the per-key dimension. Raw tokens never leave here. */
function bearerKeyHash(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) return null;
  const token = authorizationHeader.replace(/^Bearer\s+/i, "").trim();
  if (!token) return null;
  return createHash("sha256").update(token).digest("hex").slice(0, 16);
}

/** Seconds until this bucket holds one token again, from its current deficit. */
function waitSecondsForToken(bucket: FireRateLimitBucket): number {
  const deficitTokens = Math.max(0, 1 - bucket.tokens);
  return Math.max(1, Math.ceil((deficitTokens * 3600) / bucket.refillPerHour));
}

/**
 * Build the fire-route limiter middleware. No route change happens here —
 * wiring mounts it ahead of the fire handler in a follow-up change.
 */
export function fireRateLimiter(options: FireRateLimiterOptions = {}): FireRateLimiterMiddleware {
  const config = loadFireRateLimitConfig(options.env);
  const route = options.route ?? FIRE_ROUTE_PATH;
  const now = options.now ?? Date.now;

  if (config.disabled) {
    logger.warn({ route }, "FIRE_RATE_LIMIT_DISABLED=1: fire-route rate limiting is disabled");
    const passthrough = ((req: Request, res: Response, next: NextFunction) => next()) as FireRateLimiterMiddleware;
    passthrough.config = config;
    passthrough.store = new Map();
    passthrough.sweepNow = () => 0;
    passthrough.sweepPending = () => false;
    passthrough.stop = () => {};
    return passthrough;
  }

  // Insertion-ordered Map used as an LRU: every touch re-inserts the key, so
  // the first entry is always the least-recently-used bucket.
  const store = new Map<string, FireRateLimitBucket>();

  function createOrEvict(key: string, capacity: number, refillPerHour: number, nowMs: number): FireRateLimitBucket {
    if (store.size >= config.maxBuckets && !store.has(key)) {
      const oldest = store.keys().next();
      if (!oldest.done) store.delete(oldest.value);
    }
    const bucket: FireRateLimitBucket = {
      capacity,
      refillPerHour,
      tokens: capacity,
      lastRefillMs: nowMs,
      lastHitMs: nowMs,
      journalWindowId: Math.floor(nowMs / SUSTAINED_REFILL_WINDOW_MS),
      journalCount: 0,
    };
    store.set(key, bucket);
    return bucket;
  }

  function refill(bucket: FireRateLimitBucket, nowMs: number): void {
    const elapsedHours = Math.max(0, nowMs - bucket.lastRefillMs) / 3600000;
    bucket.tokens = Math.min(bucket.capacity, bucket.tokens + elapsedHours * bucket.refillPerHour);
    bucket.lastRefillMs = nowMs;
  }

  function touch(key: string, bucket: FireRateLimitBucket, nowMs: number): void {
    bucket.lastHitMs = nowMs;
    store.delete(key);
    store.set(key, bucket);
  }

  function sweepNow(): number {
    const cutoff = now() - IDLE_EVICTION_WINDOWS * SUSTAINED_REFILL_WINDOW_MS;
    let evicted = 0;
    for (const [key, bucket] of store) {
      if (bucket.lastHitMs < cutoff) {
        store.delete(key);
        evicted += 1;
      }
    }
    return evicted;
  }

  // Self-chaining sweep timer: armed only while buckets exist. An empty store
  // has nothing to evict, so the chain parks itself (no indefinite scan) and
  // is restarted by the next admitted request that materializes a bucket.
  let sweepTimer: ReturnType<typeof setTimeout> | null = null;

  function scheduleSweep(): void {
    if (options.sweepIntervalMs === 0) return; // 0 disables the timer (tests use sweepNow)
    if (sweepTimer || store.size === 0) return;
    sweepTimer = setTimeout(() => {
      sweepTimer = null;
      sweepNow();
      scheduleSweep();
    }, options.sweepIntervalMs ?? IDLE_SWEEP_INTERVAL_MS);
    sweepTimer.unref?.();
  }

  type Tripped = { dimension: FireRateLimitDimension; key: string; bucket: FireRateLimitBucket; retryAfter: number };
  type Outcome = { ok: true } | { ok: false; tripped: Tripped };

  /** Consume one token per applicable dimension; report the tightest tripped bucket. */
  function consume(publicId: string, ip: string, keyHash: string | null, nowMs: number): Outcome {
    const dimensions: Array<{ dimension: FireRateLimitDimension; key: string; capacity: number; refillPerHour: number }> = [
      { dimension: "publicId", key: `pub:${publicId}`, capacity: config.publicIdBurst, refillPerHour: config.publicIdRefillPerHour },
      { dimension: "ip", key: `ip:${ip}`, capacity: config.ipBurst, refillPerHour: config.ipRefillPerHour },
      ...(keyHash
        ? [{ dimension: "key" as const, key: `key:${keyHash}`, capacity: config.keyBurst, refillPerHour: config.keyRefillPerHour }]
        : []),
      { dimension: "global", key: `global:${route}`, capacity: config.globalBurst, refillPerHour: config.globalRefillPerHour },
    ];
    // Phase 1 — evaluate every applicable bucket without spending or creating:
    // a request that fails one dimension must not drain tokens from the others
    // (a rejected client could otherwise empty the shared global bucket via its
    // retries), and it must not materialize buckets either — an untouched key
    // is at full capacity by definition, so it admits without a store entry.
    // This keeps rejected traffic traceless: no spend, no LRU churn, and no
    // eviction that could reset another client's depleted bucket.
    const admitted: Array<{ key: string; capacity: number; refillPerHour: number; bucket: FireRateLimitBucket | null }> = [];
    let tripped: Tripped | null = null;
    for (const spec of dimensions) {
      const existing = store.get(spec.key);
      if (!existing) {
        admitted.push({ key: spec.key, capacity: spec.capacity, refillPerHour: spec.refillPerHour, bucket: null });
        continue;
      }
      touch(spec.key, existing, nowMs);
      refill(existing, nowMs);
      if (existing.tokens >= 1) {
        admitted.push({ key: spec.key, capacity: spec.capacity, refillPerHour: spec.refillPerHour, bucket: existing });
        continue;
      }
      // Several dimensions may be empty: the request needs a token in every
      // one of them, so the honest Retry-After is the longest wait.
      const retryAfter = waitSecondsForToken(existing);
      if (!tripped || retryAfter > tripped.retryAfter) {
        tripped = { dimension: spec.dimension, key: spec.key, bucket: existing, retryAfter };
      }
    }
    if (tripped) return { ok: false, tripped };
    // Phase 2 — every dimension admitted: materialize any untouched bucket
    // (at full capacity) and spend one token per bucket. Only admitted
    // requests ever reach createOrEvict, so eviction pressure comes from real
    // traffic only.
    for (const admittedDim of admitted) {
      const bucket = admittedDim.bucket ?? createOrEvict(admittedDim.key, admittedDim.capacity, admittedDim.refillPerHour, nowMs);
      bucket.tokens -= 1;
    }
    scheduleSweep();
    return { ok: true };
  }

  /** V3: first sampled WARN per bucket key per window, then every Nth trip. */
  function sampleJournal(tripped: Tripped, publicId: string, ip: string, keyHash: string | null, nowMs: number): void {
    const windowId = Math.floor(nowMs / SUSTAINED_REFILL_WINDOW_MS);
    const bucket = tripped.bucket;
    if (bucket.journalWindowId !== windowId) {
      bucket.journalWindowId = windowId;
      bucket.journalCount = 0;
    }
    bucket.journalCount += 1;
    if (bucket.journalCount !== 1 && bucket.journalCount % config.logSampleN !== 0) return;
    logger.warn({ route, ip, publicId, keyHash, dimension: tripped.dimension }, "fire route rate limited");
  }

  const middleware = ((req: Request, res: Response, next: NextFunction) => {
    const publicId = typeof req.params?.publicId === "string" ? req.params.publicId : "";
    const ip = normalizePeerIp(req.ip ?? "");
    const keyHash = bearerKeyHash(req.header?.("authorization"));

    // V5 fail-open scope: only limiter-internal logic is guarded. The tripped
    // path below throws outside this try, so a saturated bucket always 429s.
    let outcome: Outcome;
    try {
      options.injectFailure?.("admit");
      outcome = consume(publicId, ip, keyHash, now());
    } catch (error) {
      // Per-request, never latched: the next request runs the limiter afresh.
      // Unsampled by construction — no sampling logic on this path.
      logger.error(
        { route, ip, publicId, keyHash, dimension: null, error: error instanceof Error ? error.message : String(error) },
        "fire route rate limiter internal error: admitting request (fail-open)",
      );
      next();
      return;
    }
    if (!outcome.ok) {
      // Journaling must never flip a tripped outcome into an admit (V5), so
      // a journal-phase failure is swallowed here and the 429 still fires.
      try {
        options.injectFailure?.("journal");
        sampleJournal(outcome.tripped, publicId, ip, keyHash, now());
      } catch {
        // skip journaling, keep the 429
      }
      res.setHeader("Retry-After", String(outcome.tripped.retryAfter));
      throw tooManyRequests("Too many requests", {
        reason: "rate_limited",
        dimension: outcome.tripped.dimension,
      });
    }
    next();
  }) as FireRateLimiterMiddleware;

  middleware.config = config;
  middleware.store = store;
  middleware.sweepNow = sweepNow;
  middleware.sweepPending = () => sweepTimer !== null;
  middleware.stop = () => {
    if (sweepTimer) {
      clearTimeout(sweepTimer);
      sweepTimer = null;
    }
  };
  return middleware;
}
