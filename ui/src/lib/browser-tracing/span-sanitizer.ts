// The closed attribute allowlist for browser spans. Every span passes through
// `SanitizingSpanExporter` before it leaves the browser, so an attribute that
// an OpenTelemetry instrumentation adds (a full URL, a server address, an
// error message) is dropped unless it is listed here. Keep this list and the
// table in doc/browser-performance-tracing.md in sync.
//
// Part of the lazily loaded tracing chunk; the main bundle never imports it.

import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-web";
import { resourceFromAttributes, type Resource } from "@opentelemetry/resources";
import type { Attributes } from "@opentelemetry/api";

export const ALLOWED_SPAN_ATTRIBUTES: ReadonlySet<string> = new Set([
  "paperclip.page.route",
  "paperclip.page.load_type",
  "paperclip.page.outcome",
  "paperclip.page.ready_signal",
  "paperclip.page.was_hidden",
  "paperclip.page.suspended",
  "paperclip.page.view",
  "paperclip.page.navigation_type",
  "paperclip.page.ttfb_ms",
  "paperclip.page.dom_content_loaded_ms",
  "paperclip.page.load_event_ms",
  "paperclip.web_vital.name",
  "paperclip.web_vital.value",
  "paperclip.web_vital.rating",
  "paperclip.api.area",
  "paperclip.api.route",
  "paperclip.api.server_ms",
  "paperclip.api.timing_source",
  "http.request.method",
  "http.response.status_code",
  "error.type",
  "SampleRate",
]);

export const ALLOWED_RESOURCE_ATTRIBUTES: ReadonlySet<string> = new Set([
  "paperclip.instance.host",
  "service.name",
  "service.version",
  "deployment.environment.name",
  "telemetry.sdk.name",
  "telemetry.sdk.language",
  "telemetry.sdk.version",
]);

const API_AREA_PATTERN = /^[a-z][a-z0-9-]{0,40}$/;

/**
 * Closed allowlist of low-cardinality API route templates emitted on browser
 * spans as `paperclip.api.route`. Every return value of `apiRouteFromUrl` is
 * either one of these static strings or `"/other"` — URL path segments, UUIDs,
 * task identifiers, slugs, and query strings are never interpolated into the
 * output.
 *
 * Order matters when two templates share a prefix: static literal segments
 * (for example `/companies/stats`) must precede parameterized `:id` templates,
 * and specific routes must precede their trailing `/*` fallback.
 */
const API_ROUTE_RULES: ReadonlyArray<{ readonly pattern: string; readonly route: string }> = [
  // Companies collection & company-scoped endpoints
  { pattern: "/companies", route: "/companies" },
  { pattern: "/companies/stats", route: "/companies/stats" },
  { pattern: "/companies/import", route: "/companies/import" },
  { pattern: "/companies/import/preview", route: "/companies/import/preview" },
  { pattern: "/companies/:id", route: "/companies/:id" },
  { pattern: "/companies/by-prefix/:prefix/inbox/mine", route: "/companies/by-prefix/:prefix/inbox/mine" },
  { pattern: "/companies/:id/inbox/mine", route: "/companies/:id/inbox/mine" },
  { pattern: "/companies/:id/inbox-dismissals", route: "/companies/:id/inbox-dismissals" },
  { pattern: "/companies/:id/inbox-dismissals/:id", route: "/companies/:id/inbox-dismissals/:id" },
  { pattern: "/companies/:id/attention", route: "/companies/:id/attention" },
  { pattern: "/companies/:id/attention/summary", route: "/companies/:id/attention/summary" },
  { pattern: "/companies/:id/attention/tasks", route: "/companies/:id/attention/tasks" },
  { pattern: "/companies/:id/attention/history", route: "/companies/:id/attention/history" },
  { pattern: "/companies/:id/attention/run-history", route: "/companies/:id/attention/run-history" },
  { pattern: "/companies/:id/issues", route: "/companies/:id/issues" },
  { pattern: "/companies/:id/issues/summaries", route: "/companies/:id/issues/summaries" },
  { pattern: "/companies/:id/issues/chat-bootstrap", route: "/companies/:id/issues/chat-bootstrap" },
  { pattern: "/companies/:id/issues/count", route: "/companies/:id/issues/count" },
  {
    pattern: "/companies/:id/issues/external-object-summaries",
    route: "/companies/:id/issues/external-object-summaries",
  },
  { pattern: "/companies/:id/live-runs", route: "/companies/:id/live-runs" },
  { pattern: "/companies/:id/heartbeat-runs", route: "/companies/:id/heartbeat-runs" },
  { pattern: "/companies/:id/agents", route: "/companies/:id/agents" },
  { pattern: "/companies/:id/recent-tasks/me", route: "/companies/:id/recent-tasks/me" },
  { pattern: "/companies/:id/sidebar-badges", route: "/companies/:id/sidebar-badges" },
  { pattern: "/companies/:id/sidebar-preferences/me", route: "/companies/:id/sidebar-preferences/me" },
  { pattern: "/companies/:id/workspace-preferences/me", route: "/companies/:id/workspace-preferences/me" },
  { pattern: "/companies/:id/projects", route: "/companies/:id/projects" },
  { pattern: "/companies/:id/labels", route: "/companies/:id/labels" },
  { pattern: "/companies/:id/approvals", route: "/companies/:id/approvals" },
  { pattern: "/companies/:id/join-requests", route: "/companies/:id/join-requests" },
  { pattern: "/companies/:id/user-directory", route: "/companies/:id/user-directory" },
  { pattern: "/companies/:id/dashboard", route: "/companies/:id/dashboard" },
  { pattern: "/companies/:id/activity", route: "/companies/:id/activity" },
  { pattern: "/companies/:id/execution-workspaces", route: "/companies/:id/execution-workspaces" },
  { pattern: "/companies/:id/goals", route: "/companies/:id/goals" },
  { pattern: "/companies/:id/routines", route: "/companies/:id/routines" },
  { pattern: "/companies/:id/members", route: "/companies/:id/members" },
  { pattern: "/companies/:id/org", route: "/companies/:id/org" },
  { pattern: "/companies/:id/chats", route: "/companies/:id/chats" },
  { pattern: "/companies/:id/status-cards", route: "/companies/:id/status-cards" },
  { pattern: "/companies/:id/decision-queues", route: "/companies/:id/decision-queues" },
  { pattern: "/companies/:id/primary-agent/me", route: "/companies/:id/primary-agent/me" },
  { pattern: "/companies/:id/resource-memberships/me", route: "/companies/:id/resource-memberships/me" },
  { pattern: "/companies/:id/environments", route: "/companies/:id/environments" },
  { pattern: "/companies/:id/secrets", route: "/companies/:id/secrets" },
  { pattern: "/companies/:id/skills", route: "/companies/:id/skills" },
  { pattern: "/companies/:id/costs/window-spend", route: "/companies/:id/costs/window-spend" },
  { pattern: "/companies/:id/costs/quota-windows", route: "/companies/:id/costs/quota-windows" },
  { pattern: "/companies/:id/costs/retry-accounting", route: "/companies/:id/costs/retry-accounting" },
  { pattern: "/companies/:id/costs/*", route: "/companies/:id/costs/other" },
  { pattern: "/companies/:id/tools/apps/attention", route: "/companies/:id/tools/apps/attention" },
  { pattern: "/companies/:id/tools/connections", route: "/companies/:id/tools/connections" },
  { pattern: "/companies/:id/tools/gallery", route: "/companies/:id/tools/gallery" },
  { pattern: "/companies/:id/tools/profiles", route: "/companies/:id/tools/profiles" },
  { pattern: "/companies/:id/tools/policies", route: "/companies/:id/tools/policies" },
  { pattern: "/companies/:id/tools/applications", route: "/companies/:id/tools/applications" },
  { pattern: "/companies/:id/tools/*", route: "/companies/:id/tools/other" },
  { pattern: "/companies/:id/*", route: "/companies/:id/other" },

  // Issues & issue-scoped endpoints
  { pattern: "/issues", route: "/issues" },
  { pattern: "/issues/:id", route: "/issues/:id" },
  { pattern: "/issues/:id/chat-bootstrap", route: "/issues/:id/chat-bootstrap" },
  { pattern: "/issues/:id/comments", route: "/issues/:id/comments" },
  { pattern: "/issues/:id/recent-comments", route: "/issues/:id/recent-comments" },
  { pattern: "/issues/:id/queued-comments", route: "/issues/:id/queued-comments" },
  { pattern: "/issues/:id/activity", route: "/issues/:id/activity" },
  { pattern: "/issues/:id/runs", route: "/issues/:id/runs" },
  { pattern: "/issues/:id/live-runs", route: "/issues/:id/live-runs" },
  { pattern: "/issues/:id/active-run", route: "/issues/:id/active-run" },
  { pattern: "/issues/:id/interactions", route: "/issues/:id/interactions" },
  { pattern: "/issues/:id/documents", route: "/issues/:id/documents" },
  { pattern: "/issues/:id/documents/:id", route: "/issues/:id/documents/:id" },
  { pattern: "/issues/:id/attachments", route: "/issues/:id/attachments" },
  { pattern: "/issues/:id/work-products", route: "/issues/:id/work-products" },
  { pattern: "/issues/:id/approvals", route: "/issues/:id/approvals" },
  { pattern: "/issues/:id/read", route: "/issues/:id/read" },
  { pattern: "/issues/:id/inbox-archive", route: "/issues/:id/inbox-archive" },
  { pattern: "/issues/:id/recovery-actions", route: "/issues/:id/recovery-actions" },
  { pattern: "/issues/:id/tree-control/state", route: "/issues/:id/tree-control/state" },
  { pattern: "/issues/:id/tree-holds", route: "/issues/:id/tree-holds" },
  { pattern: "/issues/:id/context-usage", route: "/issues/:id/context-usage" },
  { pattern: "/issues/:id/cost-summary", route: "/issues/:id/cost-summary" },
  { pattern: "/issues/:id/external-object-summary", route: "/issues/:id/external-object-summary" },
  { pattern: "/issues/:id/external-objects", route: "/issues/:id/external-objects" },
  { pattern: "/issues/:id/runner-goal", route: "/issues/:id/runner-goal" },
  { pattern: "/issues/:id/watchdog", route: "/issues/:id/watchdog" },
  { pattern: "/issues/:id/cases", route: "/issues/:id/cases" },
  { pattern: "/issues/:id/browsers", route: "/issues/:id/browsers" },
  { pattern: "/issues/:id/*", route: "/issues/:id/other" },

  // Auth, health, instance, cloud, plugins, preferences
  { pattern: "/auth/get-session", route: "/auth/get-session" },
  { pattern: "/auth/profile", route: "/auth/profile" },
  { pattern: "/auth/sign-in/email", route: "/auth/sign-in/email" },
  { pattern: "/auth/sign-out", route: "/auth/sign-out" },
  { pattern: "/auth/sign-up/email", route: "/auth/sign-up/email" },
  { pattern: "/auth/*", route: "/auth/other" },
  { pattern: "/cli-auth/me", route: "/cli-auth/me" },
  { pattern: "/health", route: "/health" },
  { pattern: "/instance/settings", route: "/instance/settings" },
  { pattern: "/instance/settings/experimental", route: "/instance/settings/experimental" },
  { pattern: "/instance/settings/general", route: "/instance/settings/general" },
  { pattern: "/cloud/stacks", route: "/cloud/stacks" },
  { pattern: "/plugins/ui-contributions", route: "/plugins/ui-contributions" },
  { pattern: "/plugins/:id", route: "/plugins/:id" },
  { pattern: "/plugins/:id/health", route: "/plugins/:id/health" },
  { pattern: "/plugins/:id/dashboard", route: "/plugins/:id/dashboard" },
  { pattern: "/plugins/*", route: "/plugins/other" },
  { pattern: "/announcements/current", route: "/announcements/current" },
  { pattern: "/workspace-preferences/me", route: "/workspace-preferences/me" },
  { pattern: "/sidebar-preferences/me", route: "/sidebar-preferences/me" },

  // Top-level entity resources
  { pattern: "/agents/:id", route: "/agents/:id" },
  { pattern: "/agents/:id/runtime-state", route: "/agents/:id/runtime-state" },
  { pattern: "/agents/:id/task-sessions", route: "/agents/:id/task-sessions" },
  { pattern: "/agents/:id/*", route: "/agents/:id/other" },
  { pattern: "/heartbeat-runs/:id", route: "/heartbeat-runs/:id" },
  { pattern: "/heartbeat-runs/:id/events", route: "/heartbeat-runs/:id/events" },
  { pattern: "/heartbeat-runs/:id/log", route: "/heartbeat-runs/:id/log" },
  { pattern: "/heartbeat-runs/:id/issues", route: "/heartbeat-runs/:id/issues" },
  { pattern: "/heartbeat-runs/:id/provider-trace", route: "/heartbeat-runs/:id/provider-trace" },
  { pattern: "/heartbeat-runs/:id/*", route: "/heartbeat-runs/:id/other" },
  { pattern: "/approvals/:id", route: "/approvals/:id" },
  { pattern: "/approvals/:id/comments", route: "/approvals/:id/comments" },
  { pattern: "/approvals/:id/issues", route: "/approvals/:id/issues" },
  { pattern: "/approvals/:id/*", route: "/approvals/:id/other" },
  { pattern: "/decisions/:id", route: "/decisions/:id" },
  { pattern: "/decisions/:id/*", route: "/decisions/:id/other" },
  { pattern: "/projects/:id", route: "/projects/:id" },
  { pattern: "/projects/:id/*", route: "/projects/:id/other" },
  { pattern: "/cases/:id", route: "/cases/:id" },
  { pattern: "/cases/:id/*", route: "/cases/:id/other" },
  { pattern: "/routines/:id", route: "/routines/:id" },
  { pattern: "/routines/:id/*", route: "/routines/:id/other" },
  { pattern: "/execution-workspaces/:id", route: "/execution-workspaces/:id" },
  { pattern: "/execution-workspaces/:id/*", route: "/execution-workspaces/:id/other" },
  { pattern: "/assets/:id/content", route: "/assets/:id/content" },
  { pattern: "/attachments/:id/content", route: "/attachments/:id/content" },
];

const COMPILED_API_ROUTE_RULES = API_ROUTE_RULES.map((rule) => ({
  segments: rule.pattern.slice(1).split("/"),
  route: rule.route,
}));

const ALLOWED_API_ROUTES: ReadonlySet<string> = new Set([
  ...API_ROUTE_RULES.map((rule) => rule.route),
  "/other",
]);

function matchesRoutePattern(segments: readonly string[], pattern: readonly string[]): boolean {
  const wildcard = pattern[pattern.length - 1] === "*";
  if (wildcard) {
    // `*` matches one or more non-empty trailing segments.
    if (segments.length < pattern.length) return false;
  } else if (segments.length !== pattern.length) {
    return false;
  }
  const fixedCount = wildcard ? pattern.length - 1 : pattern.length;
  for (let i = 0; i < fixedCount; i++) {
    const expected = pattern[i]!;
    const actual = segments[i]!;
    if (expected === ":id") {
      if (actual.length === 0) return false;
    } else if (actual !== expected) {
      return false;
    }
  }
  if (wildcard) {
    for (let i = fixedCount; i < segments.length; i++) {
      if (segments[i]!.length === 0) return false;
    }
  }
  return true;
}

/**
 * Scrubbed, closed-allowlist route template for an `/api/` URL, such as
 * `/companies/:id/inbox/mine` or `/issues/:id/chat-bootstrap`. Returns `null`
 * for non-`/api/` URLs, and falls back to `/companies/:id/other`,
 * `/issues/:id/other`, or `/other` for unrecognized paths so UUIDs, task
 * identifiers, slugs, and query values are never emitted.
 */
export function apiRouteFromUrl(url: string): string | null {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return null;
  }
  if (!pathname.startsWith("/api/")) return null;
  const trimmed = pathname.slice(5).replace(/\/+$/, "");
  if (trimmed.length === 0) return "/other";
  const segments = trimmed.split("/");
  for (const rule of COMPILED_API_ROUTE_RULES) {
    if (matchesRoutePattern(segments, rule.segments)) return rule.route;
  }
  return "/other";
}

const SERVER_TIMING_METRIC_PRIORITY = ["paperclip_api", "paperclip_inbox"] as const;

function roundServerTimingMs(value: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.round(value * 10) / 10;
}

/**
 * Extracts the Paperclip server processing time in milliseconds from a
 * `PerformanceResourceTiming` entry's `serverTiming` list. Prefers the
 * request-wide `paperclip_api` metric and falls back to `paperclip_inbox`.
 */
export function serverTimingMsFromResource(entry: PerformanceResourceTiming): number | null {
  const entries = (entry as PerformanceResourceTiming & { serverTiming?: readonly PerformanceServerTiming[] }).serverTiming;
  if (!entries || entries.length === 0) return null;
  for (const metricName of SERVER_TIMING_METRIC_PRIORITY) {
    for (const timing of entries) {
      if (timing?.name !== metricName) continue;
      const rounded = roundServerTimingMs(timing.duration);
      if (rounded !== null) return rounded;
    }
  }
  return null;
}

function splitHeaderRespectingQuotes(value: string, delimiter: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (inQuotes && ch === "\\") {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === "\"") {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (!inQuotes && ch === delimiter) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

/**
 * Extracts `paperclip_api` (or fallback `paperclip_inbox`) duration in ms from
 * an HTTP `Server-Timing` header string for live fetch spans.
 */
export function serverTimingMsFromHeader(header: string | null | undefined): number | null {
  if (!header) return null;
  const durations = new Map<string, number>();
  for (const rawMetric of splitHeaderRespectingQuotes(header, ",")) {
    const parts = splitHeaderRespectingQuotes(rawMetric, ";");
    const name = parts[0]?.trim();
    if (!name || !SERVER_TIMING_METRIC_PRIORITY.includes(name as (typeof SERVER_TIMING_METRIC_PRIORITY)[number])) {
      continue;
    }
    for (const rawParam of parts.slice(1)) {
      const eq = rawParam.indexOf("=");
      if (eq < 0) continue;
      const key = rawParam.slice(0, eq).trim().toLowerCase();
      if (key !== "dur") continue;
      let rawValue = rawParam.slice(eq + 1).trim();
      if (rawValue.length >= 2 && rawValue.startsWith("\"") && rawValue.endsWith("\"")) {
        rawValue = rawValue.slice(1, -1).trim();
      }
      if (rawValue.length === 0) continue;
      const rounded = roundServerTimingMs(Number(rawValue));
      if (rounded !== null && !durations.has(name)) {
        durations.set(name, rounded);
      }
      break;
    }
  }
  for (const metricName of SERVER_TIMING_METRIC_PRIORITY) {
    const value = durations.get(metricName);
    if (value !== undefined) return value;
  }
  return null;
}

/**
 * The first path segment after `/api/` when it is a fixed lowercase word such
 * as `issues` or `companies`; `other` for anything else. Ids, query strings,
 * and the rest of the path are never kept. Use `paperclip.api.route` for the
 * scrubbed route template.
 */
export function apiAreaFromUrl(url: string): string | null {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return null;
  }
  if (!pathname.startsWith("/api/")) return null;
  const segment = pathname.split("/")[2] ?? "";
  return API_AREA_PATTERN.test(segment) ? segment : "other";
}

function pickAttributes(source: Attributes, allowed: ReadonlySet<string>): Attributes {
  const result: Attributes = {};
  for (const [key, value] of Object.entries(source)) {
    if (allowed.has(key)) result[key] = value;
  }
  return result;
}

const sanitizedResources = new WeakMap<Resource, Resource>();

function sanitizeResource(resource: Resource): Resource {
  let sanitized = sanitizedResources.get(resource);
  if (!sanitized) {
    sanitized = resourceFromAttributes(pickAttributes(resource.attributes, ALLOWED_RESOURCE_ATTRIBUTES));
    sanitizedResources.set(resource, sanitized);
  }
  return sanitized;
}

export function sanitizeSpan(span: ReadableSpan): ReadableSpan {
  const attributes = pickAttributes(span.attributes, ALLOWED_SPAN_ATTRIBUTES);
  const existingRoute = attributes["paperclip.api.route"];
  if (existingRoute !== undefined && (typeof existingRoute !== "string" || !ALLOWED_API_ROUTES.has(existingRoute))) {
    delete attributes["paperclip.api.route"];
  }
  const serverMs = attributes["paperclip.api.server_ms"];
  if (serverMs !== undefined) {
    const rounded = typeof serverMs === "number" ? roundServerTimingMs(serverMs) : null;
    if (rounded === null) {
      delete attributes["paperclip.api.server_ms"];
    } else {
      attributes["paperclip.api.server_ms"] = rounded;
    }
  }
  const url = span.attributes["url.full"];
  if (typeof url === "string") {
    const area = apiAreaFromUrl(url);
    if (area) attributes["paperclip.api.area"] = area;
    const route = apiRouteFromUrl(url);
    if (route) attributes["paperclip.api.route"] = route;
  }
  return {
    name: span.name,
    kind: span.kind,
    spanContext: () => span.spanContext(),
    parentSpanContext: span.parentSpanContext,
    startTime: span.startTime,
    endTime: span.endTime,
    // A status message can carry a URL or error text; keep only the code.
    status: { code: span.status.code },
    attributes,
    links: [],
    // Any span event keeps its name and time, never its attributes. The fetch
    // instrumentation runs with `ignoreNetworkEvents`, so request spans have none.
    events: span.events.map((event) => ({ name: event.name, time: event.time, droppedAttributesCount: 0 })),
    duration: span.duration,
    ended: span.ended,
    resource: sanitizeResource(span.resource),
    instrumentationScope: span.instrumentationScope,
    droppedAttributesCount: 0,
    droppedEventsCount: span.droppedEventsCount,
    droppedLinksCount: 0,
  };
}

export class SanitizingSpanExporter implements SpanExporter {
  constructor(private readonly inner: SpanExporter) {}

  export(spans: ReadableSpan[], resultCallback: Parameters<SpanExporter["export"]>[1]): void {
    this.inner.export(spans.map(sanitizeSpan), resultCallback);
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush?.() ?? Promise.resolve();
  }
}
