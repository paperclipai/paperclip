import type { RequestHandler } from "express";
import { captureSlowApiRequest, sentrySlowWarningsEnabled } from "../sentry.js";

// Express exposes the concrete mount URL, so only use the fixed API mounts.
const STATIC_API_MOUNTS = new Set([
  "", "/api", "/api/auth", "/api/cloud", "/api/companies", "/api/customer-success/v1",
  "/api/health", "/api/internal/cloud-inference", "/api/liveness", "/api/ready",
]);
const EXCLUDED_ROUTES = new Set([
  "/api/board/chat/stream",
  "/api/plugins/:pluginId/bridge/stream/:channel",
  "/api/heartbeat-runs/:runId/log",
  "/api/workspace-operations/:operationId/log",
  "/api/plugins/:pluginId/logs",
]);

export const slowApiRequest: RequestHandler = (req, res, next) => {
  if (!sentrySlowWarningsEnabled() || req.headers.upgrade) return next();
  const startedAt = performance.now();
  let routePattern: string | undefined;
  const writeHead = res.writeHead as (...args: unknown[]) => typeof res;
  res.writeHead = function (this: typeof res, ...args: unknown[]) {
    // The router's base URL is still in scope when it writes the response.
    const path: unknown = req.route?.path;
    if (typeof path === "string" && STATIC_API_MOUNTS.has(req.baseUrl.toLowerCase())) {
      const pattern = `${req.baseUrl.toLowerCase()}${path === "/" && req.baseUrl ? "" : path}`;
      if ((pattern === "/api" || pattern.startsWith("/api/")) && !EXCLUDED_ROUTES.has(pattern)) {
        routePattern = pattern;
      }
    }
    return writeHead.apply(this, args);
  } as typeof res.writeHead;
  res.once("finish", () => {
    if (!routePattern) return;
    const contentType = String(res.getHeader("Content-Type") ?? "");
    if (/^(text\/event-stream|application\/x-ndjson)\b/i.test(contentType)) return;
    if (String(res.getHeader("Content-Disposition") ?? "").startsWith("attachment")) return;
    captureSlowApiRequest(req.method, routePattern, performance.now() - startedAt);
  });
  next();
};
