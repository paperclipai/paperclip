import { Router } from "express";
import {
  onboardingTelemetryEventSchema,
  onboardingTelemetryEventToAnalyticsProperties,
  type OnboardingTelemetryEventInput,
} from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { emitServerTelemetryPluginEvent, isServerTelemetryActive } from "../telemetry.js";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";

const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_MAX_EVENTS_PER_WINDOW = 120;
const MAX_TRACKED_ACTORS = 2_000;
const MAX_CLIENT_CLOCK_SKEW_MS = 5 * 60_000;

export const TELEMETRY_DELIVERED_HEADER = "X-Paperclip-Telemetry-Delivered";

function resolveSafeOccurredAt(raw: string | undefined, serverNowMs: number): string | undefined {
  if (!raw) return undefined;
  const parsedMs = Date.parse(raw);
  if (!Number.isFinite(parsedMs)) return undefined;
  if (Math.abs(parsedMs - serverNowMs) > MAX_CLIENT_CLOCK_SKEW_MS) return undefined;
  return new Date(parsedMs).toISOString();
}

export interface OnboardingTelemetryRouteOptions {
  windowMs?: number;
  maxEventsPerWindow?: number;
  now?: () => number;
}

/**
 * First-party board endpoint for server-side onboarding funnel telemetry.
 *
 * Events are validated against a strict allowlist schema (enums, booleans,
 * bounded integers, and safe slugs only — never free-form text or secrets)
 * and dispatched through `server/src/telemetry.ts` to active telemetry plugin
 * subscribers (`telemetry.events.subscribe`).
 *
 * The response sets `X-Paperclip-Telemetry-Delivered: 1` when an active
 * server-side telemetry plugin subscriber accepts the event, and `0` when
 * server-side delivery is inactive or refused (self-hosted installs without a
 * telemetry plugin, sleeping/unavailable plugin workers, or telemetry opted
 * out). Browser callers can fall back to client-side analytics only when the
 * header is `0`, guaranteeing single-sender delivery with no silent loss.
 */
export function onboardingTelemetryRoutes(options: OnboardingTelemetryRouteOptions = {}) {
  const router = Router();
  const windowMs = options.windowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS;
  const maxEventsPerWindow = options.maxEventsPerWindow ?? DEFAULT_MAX_EVENTS_PER_WINDOW;
  const now = options.now ?? Date.now;
  const actorBuckets = new Map<string, { windowStart: number; count: number }>();

  function allowActor(actorKey: string): boolean {
    const current = now();
    const bucket = actorBuckets.get(actorKey);
    if (!bucket || current - bucket.windowStart >= windowMs) {
      if (actorBuckets.size >= MAX_TRACKED_ACTORS) {
        for (const [key, entry] of actorBuckets) {
          if (current - entry.windowStart >= windowMs) actorBuckets.delete(key);
        }
        if (actorBuckets.size >= MAX_TRACKED_ACTORS) {
          const oldestKey = actorBuckets.keys().next().value;
          if (oldestKey !== undefined) actorBuckets.delete(oldestKey);
        }
      }
      actorBuckets.set(actorKey, { windowStart: current, count: 1 });
      return true;
    }
    if (bucket.count >= maxEventsPerWindow) return false;
    bucket.count += 1;
    return true;
  }

  router.post(
    "/onboarding/telemetry",
    (req, _res, next) => {
      assertBoard(req);
      next();
    },
    validate(onboardingTelemetryEventSchema),
    async (req, res) => {
      assertBoard(req);
      const body = req.body as OnboardingTelemetryEventInput;
      if (body.companyId) {
        assertCompanyAccess(req, body.companyId);
      }
      const actor = getActorInfo(req);
      if (!allowActor(actor.actorId)) {
        res.status(429).json({ error: "Too many onboarding telemetry events" });
        return;
      }
      let delivered = false;
      if (isServerTelemetryActive()) {
        const properties = onboardingTelemetryEventToAnalyticsProperties(body);
        const occurredAt = resolveSafeOccurredAt(body.occurredAt, now());
        const outcome = await emitServerTelemetryPluginEvent(
          body.event,
          properties,
          {
            userId: actor.actorId,
            companyId: body.companyId ?? null,
          },
          occurredAt ? { occurredAt } : undefined,
        );
        delivered = outcome === "accepted" || outcome === "timed_out";
      }
      res.setHeader(TELEMETRY_DELIVERED_HEADER, delivered ? "1" : "0");
      res.status(204).end();
    },
  );

  return router;
}
