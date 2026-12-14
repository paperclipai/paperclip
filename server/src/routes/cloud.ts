import { Router } from "express";
import { forbidden, HttpError, notFound } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { CloudPortfolioError, type CloudPortfolioPhase } from "../services/cloud-portfolio-error.js";
import {
  cloudTenantServerCallHeaders,
  getCloudStackContext,
  type CloudInstanceEnv,
} from "../services/cloud-instance.js";

const DEFAULT_PORTFOLIO_CACHE_TTL_MS = 30_000;
const CLOUD_PORTFOLIO_PATH = "/v1/tenant/portfolio";
const RETRYABLE_FETCH_RESET_CODES = new Set(["ECONNRESET", "UND_ERR_SOCKET"]);
const PORTFOLIO_DEADLINE_MS = 10_000;
const DEFAULT_FIRST_ATTEMPT_TIMEOUT_MS = 5_000;

const MAX_RETRY_AFTER_SECONDS = 300;

type PortfolioCacheEntry = {
  expiresAt: number;
  payload: unknown;
};

function retryAfterSeconds(value: string | null, currentTime: number): number | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  const seconds = /^\d+$/.test(trimmed)
    ? Number(trimmed)
    : Math.ceil((Date.parse(trimmed) - currentTime) / 1000);
  if (!Number.isFinite(seconds)) return null;
  return Math.min(Math.max(seconds, 1), MAX_RETRY_AFTER_SECONDS);
}

export function cloudRoutes(opts: {
  runtimeEnv?: CloudInstanceEnv;
  fetchImpl?: typeof fetch;
  now?: () => number;
  cacheTtlMs?: number;
  firstAttemptTimeoutMs?: number;
} = {}) {
  const router = Router();
  const runtimeEnv = opts.runtimeEnv ?? process.env;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? Date.now;
  const cacheTtlMs = opts.cacheTtlMs ?? DEFAULT_PORTFOLIO_CACHE_TTL_MS;
  const firstAttemptTimeoutMs = opts.firstAttemptTimeoutMs ?? DEFAULT_FIRST_ATTEMPT_TIMEOUT_MS;
  const portfolioCache = new Map<string, PortfolioCacheEntry>();

  router.get("/stacks", async (req, res) => {
    const context = getCloudStackContext(runtimeEnv);
    if (!context) {
      throw notFound("Cloud stack portfolio is unavailable");
    }
    if (req.actor.source !== "cloud_tenant" || !req.actor.userId?.trim()) {
      throw forbidden("Trusted Cloud tenant access required", {
        code: "cloud_tenant_required",
      });
    }

    const tenantCallHeaders = cloudTenantServerCallHeaders(runtimeEnv);
    if (!context.cloudOrigin || !context.stackId || !tenantCallHeaders) {
      throw new HttpError(503, "Paperclip Cloud portfolio is not configured", {
        code: "cloud_portfolio_not_configured",
      });
    }

    const actorUserId = req.actor.userId.trim();
    const cacheKey = `${context.cloudOrigin}\n${context.stackId}\n${actorUserId}`;
    const currentTime = now();
    for (const [key, entry] of portfolioCache) {
      if (entry.expiresAt <= currentTime) portfolioCache.delete(key);
    }
    const cached = portfolioCache.get(cacheKey);
    if (cached) {
      res.setHeader("Cache-Control", "no-store");
      res.json(cached.payload);
      return;
    }

    let portfolioUrl: URL;
    try {
      portfolioUrl = new URL(CLOUD_PORTFOLIO_PATH, context.cloudOrigin);
    } catch {
      throw new HttpError(503, "Paperclip Cloud portfolio is not configured", {
        code: "cloud_portfolio_not_configured",
      });
    }

    const startedAt = performance.now();
    let phase: CloudPortfolioPhase = "fetch";
    let upstreamStatus: number | null = null;
    let upstreamSignal: AbortSignal | undefined;
    const portfolioError = (
      kind: "upstream" | "invalid_response",
      error?: unknown,
      deadlineExceeded = upstreamSignal?.aborted === true,
    ) => {
      const reportableError = new CloudPortfolioError(kind, {
        phase,
        elapsedMs: performance.now() - startedAt,
        upstreamStatus,
        deadlineExceeded,
      }, error);
      // Preserve the route callsite instead of grouping by this helper frame.
      Error.captureStackTrace?.(reportableError, portfolioError);
      return reportableError;
    };

    try {
      upstreamSignal = AbortSignal.timeout(PORTFOLIO_DEADLINE_MS);
      let upstream: Response;
      for (let attempt = 1; ; attempt++) {
        const firstAttempt = attempt === 1 ? new AbortController() : null;
        const firstAttemptTimer = firstAttempt
          ? setTimeout(() => firstAttempt.abort(
            new DOMException("Paperclip Cloud portfolio first attempt timed out", "TimeoutError"),
          ), firstAttemptTimeoutMs)
          : null;
        try {
          upstream = await fetchImpl(portfolioUrl, {
            method: "GET",
            // Never carry the server credentials to a redirect target.
            redirect: "error",
            headers: {
              accept: "application/json",
              ...tenantCallHeaders,
              "x-paperclip-cloud-user-id": actorUserId,
              "x-paperclip-cloud-stack-id": context.stackId,
            },
            signal: firstAttempt ? AbortSignal.any([upstreamSignal, firstAttempt.signal]) : upstreamSignal,
          });
          break;
        } catch (error) {
          const stalled = firstAttempt?.signal.aborted === true && !upstreamSignal.aborted;
          const { diagnostics } = portfolioError("upstream", error, stalled || upstreamSignal.aborted);
          const reset = RETRYABLE_FETCH_RESET_CODES.has(String(diagnostics.networkCode));
          if (attempt > 1 || !(stalled || reset)) throw error;
          logger.warn(
            { cloudPortfolio: diagnostics },
            stalled
              ? "Paperclip Cloud portfolio request stalled; retrying once"
              : "Paperclip Cloud portfolio connection reset; retrying once",
          );
        } finally {
          if (firstAttemptTimer) clearTimeout(firstAttemptTimer);
        }
      }
      phase = "http_response";
      upstreamStatus = upstream.status;
      if (upstream.status === 429) {
        logger.warn(
          { cloudPortfolio: portfolioError("upstream").diagnostics },
          "Paperclip Cloud portfolio request rate limited",
        );
        const retryAfter = retryAfterSeconds(upstream.headers.get("retry-after"), now());
        if (retryAfter !== null) res.setHeader("Retry-After", String(retryAfter));
        throw new HttpError(429, "Paperclip Cloud portfolio is rate limited", {
          code: "cloud_portfolio_rate_limited",
        });
      }
      if (!upstream.ok) {
        const error = portfolioError("upstream");
        logger.warn(
          { cloudPortfolio: error.diagnostics },
          "Paperclip Cloud portfolio request failed",
        );
        throw error;
      }

      phase = "response_body";
      let payload: unknown;
      try {
        payload = await upstream.json();
      } catch (error) {
        throw portfolioError("invalid_response", error);
      }
      phase = "response_write";
      portfolioCache.set(cacheKey, {
        expiresAt: currentTime + cacheTtlMs,
        payload,
      });
      res.setHeader("Cache-Control", "no-store");
      res.json(payload);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      const reportableError = portfolioError("upstream", error);
      logger.warn(
        { cloudPortfolio: reportableError.diagnostics },
        "Paperclip Cloud portfolio request failed",
      );
      throw reportableError;
    }
  });

  return router;
}
