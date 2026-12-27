import { AsyncLocalStorage } from "node:async_hooks";
import type { Request, RequestHandler } from "express";
import {
  scopedTelemetryCompanyId,
  scopedTelemetryPerson,
  scopedTelemetryRunId,
  scopedTelemetryTaskId,
} from "./telemetry-company-scope.js";

/**
 * Request-scoped telemetry context for server telemetry plugin subscribers.
 *
 * The store holds the live request so the acting user is read from the
 * authenticated actor when an event is tracked, whichever middleware set it.
 * Optional browser tracing headers only correlate an event with a browser
 * session and window; they never identify a person and never authorize anything.
 */
type TelemetryRequestStore = {
  req: Request;
  sessionId: string | null;
  windowId: string | null;
  // False once the response finishes. Work that outlives its request (timers,
  // background loops started during the request) must not keep attributing
  // events to that request's user or session.
  active: boolean;
};

export type TelemetryAttribution = "request" | "task_creator" | "task_assigner" | "run_owner" | "none";

export type TelemetryEventContext = {
  userId?: string;
  attributedVia?: TelemetryAttribution;
  companyId?: string;
  taskId?: string;
  runId?: string;
  sessionId?: string;
  windowId?: string;
};

export const TELEMETRY_SESSION_ID_HEADER = "x-telemetry-session-id";
export const TELEMETRY_WINDOW_ID_HEADER = "x-telemetry-window-id";
const LEGACY_POSTHOG_SESSION_ID_HEADER = "x-posthog-session-id";
const LEGACY_POSTHOG_WINDOW_ID_HEADER = "x-posthog-window-id";

const storage = new AsyncLocalStorage<TelemetryRequestStore>();
const TRACING_ID_RE = /^[A-Za-z0-9-]{1,64}$/;

function readTracingHeader(req: Request, name: string): string | null {
  const value = req.headers[name];
  const raw = Array.isArray(value) ? value[0] : value;
  const trimmed = raw?.trim();
  return trimmed && TRACING_ID_RE.test(trimmed) ? trimmed : null;
}

/**
 * Express middleware that opens the request-scoped telemetry context for the
 * lifetime of the HTTP response.
 */
export function telemetryRequestContextMiddleware(): RequestHandler {
  return (req, res, next) => {
    const store: TelemetryRequestStore = {
      req,
      sessionId:
        readTracingHeader(req, TELEMETRY_SESSION_ID_HEADER)
        ?? readTracingHeader(req, LEGACY_POSTHOG_SESSION_ID_HEADER),
      windowId:
        readTracingHeader(req, TELEMETRY_WINDOW_ID_HEADER)
        ?? readTracingHeader(req, LEGACY_POSTHOG_WINDOW_ID_HEADER),
      active: true,
    };
    const end = () => {
      store.active = false;
    };
    res.once("finish", end);
    res.once("close", end);
    storage.run(store, next);
  };
}

/**
 * Zero-overhead gated middleware that opens the AsyncLocalStorage context only
 * while a server telemetry plugin subscriber is active and telemetry is not
 * opted out. Installs without an active telemetry plugin skip context capture
 * and ignore browser tracing headers.
 */
export function createGatedTelemetryRequestContextMiddleware(
  isPluginActive: () => boolean,
): RequestHandler {
  const inner = telemetryRequestContextMiddleware();
  return (req, res, next) => {
    if (!isPluginActive()) {
      next();
      return;
    }
    inner(req, res, next);
  };
}

function actingUserId(req: Request): string | undefined {
  const actor = req.actor;
  if (!actor || actor.type !== "board" || !actor.userId) return undefined;
  // Local implicit and Cloud control actors are not a signed-in person.
  if (actor.source === "local_implicit" || actor.source === "cloud_control") return undefined;
  return actor.userId;
}

/**
 * The company the request acts in, when the request itself says so: an agent
 * actor's company, the route's `:companyId`, or else the board actor's only
 * company. A board user with several companies on a route without `:companyId`
 * has no known company.
 */
function knownCompanyId(req: Request): string | undefined {
  if (req.actor?.companyId) return req.actor.companyId;
  const fromParams = (req.params as Record<string, unknown> | undefined)?.companyId;
  if (typeof fromParams === "string" && fromParams) return fromParams;
  const companyIds = req.actor?.companyIds;
  return companyIds?.length === 1 ? companyIds[0] : undefined;
}

/** Snapshot of the current request's telemetry context, taken at track time. */
export function captureTelemetryEventContext(): TelemetryEventContext | undefined {
  const store = storage.getStore();
  const context: TelemetryEventContext = {};
  if (store?.active) {
    const userId = actingUserId(store.req);
    const companyId = knownCompanyId(store.req);
    if (userId) {
      context.userId = userId;
      context.attributedVia = "request";
    }
    if (companyId) context.companyId = companyId;
    if (store.sessionId) context.sessionId = store.sessionId;
    if (store.windowId) context.windowId = store.windowId;
  }
  if (!context.userId) {
    const person = scopedTelemetryPerson();
    if (person) {
      context.userId = person.userId;
      context.attributedVia = person.attributedVia;
    }
  }
  if (!context.companyId) {
    const scopedCompanyId = scopedTelemetryCompanyId();
    if (scopedCompanyId) context.companyId = scopedCompanyId;
  }
  const scopedTaskId = scopedTelemetryTaskId();
  if (scopedTaskId) context.taskId = scopedTaskId;
  const scopedRunId = scopedTelemetryRunId();
  if (scopedRunId) context.runId = scopedRunId;
  return Object.keys(context).length > 0 ? context : undefined;
}
