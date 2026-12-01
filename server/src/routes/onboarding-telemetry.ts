import { Router } from "express";
import {
  onboardingTelemetryEventSchema,
  onboardingTelemetryEventToPostHogProperties,
  type OnboardingTelemetryEventInput,
} from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { trackCloudPostHogEvent } from "../telemetry.js";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";

/**
 * First-party board endpoint for server-side onboarding funnel telemetry.
 *
 * Events are validated against a strict allowlist schema (enums, booleans,
 * bounded integers, and safe slugs only — never free-form text or secrets)
 * and forwarded straight to PostHog via `posthog-node` on Paperclip Cloud.
 * Routing onboarding funnel events through the server avoids adblockers and
 * browser `posthog-js` lazy-load races. On self-hosted installs,
 * `trackCloudPostHogEvent` is a no-op and the route returns 204 immediately.
 */
export function onboardingTelemetryRoutes() {
  const router = Router();

  router.post(
    "/onboarding/telemetry",
    validate(onboardingTelemetryEventSchema),
    (req, res) => {
      assertBoard(req);
      const body = req.body as OnboardingTelemetryEventInput;
      if (body.companyId) {
        assertCompanyAccess(req, body.companyId);
      }
      const actor = getActorInfo(req);
      const properties = onboardingTelemetryEventToPostHogProperties(body);
      trackCloudPostHogEvent(body.event, properties, {
        userId: actor.actorId,
        companyId: body.companyId ?? null,
      });
      res.status(204).end();
    },
  );

  return router;
}
