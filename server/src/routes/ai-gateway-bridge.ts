import type { NextFunction, Request, Response } from "express";
import { Router } from "express";
import {
  AI_GATEWAY_BRIDGE_MAX_BODY_BYTES,
  AI_GATEWAY_BRIDGE_PATH,
} from "@paperclipai/shared";
import {
  aiGatewayBridgeKeyMatches,
  getAiGatewayBridgeSession,
  requestThroughAiGatewayBridge,
} from "../services/ai-gateway-bridge.js";

const BRIDGE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FORWARDED_EXACT_HEADERS = new Set([
  "accept",
  "anthropic-version",
  "anthropic-beta",
  "authorization",
  "content-type",
  "openai-beta",
  "openai-organization",
  "openai-project",
  "user-agent",
  "x-api-key",
]);
const FORWARDED_PREFIX_HEADERS = ["x-stainless-"];

function jsonError(
  res: Response,
  status: number,
  message: string,
  code?: string,
): void {
  res.status(status).json({
    error: {
      message,
      type: status === 401 ? "authentication_error" : "api_error",
      ...(code ? { code } : {}),
    },
  });
}

function bearerToken(req: Request): string | null {
  const raw = req.headers.authorization;
  const value = Array.isArray(raw) ? raw[0] : raw;
  const match = value ? /^Bearer\s+(.+)$/i.exec(value.trim()) : null;
  return match?.[1]?.trim() ?? null;
}

function bridgeToken(req: Request): string | null {
  const bearer = bearerToken(req);
  if (bearer) return bearer;
  const raw = req.headers["x-api-key"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value?.trim() ?? null;
}

function forwardedHeaders(req: Request): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, rawValue] of Object.entries(req.headers)) {
    if (rawValue === undefined) continue;
    const key = name.toLowerCase();
    const forwarded =
      FORWARDED_EXACT_HEADERS.has(key) ||
      FORWARDED_PREFIX_HEADERS.some((prefix) => key.startsWith(prefix));
    if (!forwarded) continue;
    headers[key] = Array.isArray(rawValue) ? rawValue.join(", ") : rawValue;
  }
  return headers;
}

/**
 * Raw streaming proxy for the local gateway bridge. Mount before JSON and
 * compression so model requests and SSE responses pass through untouched.
 */
export function aiGatewayBridgeProxyRoutes(): Router {
  const router = Router();

  router.use((req, res) => {
    if (req.method !== "GET" && req.method !== "POST" && req.method !== "DELETE") {
      jsonError(res, 405, "Method not allowed", "method_not_allowed");
      return;
    }
    let url: URL;
    try {
      url = new URL(req.originalUrl, "http://paperclip.invalid");
    } catch {
      jsonError(res, 400, "Invalid request path", "invalid_path");
      return;
    }
    const prefix = `${AI_GATEWAY_BRIDGE_PATH}/`;
    if (!url.pathname.startsWith(prefix)) {
      jsonError(res, 404, "Not found", "not_found");
      return;
    }
    const segments = url.pathname.slice(prefix.length).split("/");
    const bridgeId = segments[0] ?? "";
    if (!BRIDGE_ID_PATTERN.test(bridgeId) || segments[1] !== "v1") {
      jsonError(res, 404, "Not found", "not_found");
      return;
    }
    const session = getAiGatewayBridgeSession(bridgeId);
    if (!session) {
      jsonError(
        res,
        503,
        "The local gateway is offline. Keep the gateway command running, then retry.",
        "gateway_offline",
      );
      return;
    }
    const token = bridgeToken(req);
    if (!token || !aiGatewayBridgeKeyMatches(session.keyHash, token)) {
      jsonError(res, 401, "Invalid gateway credential", "invalid_credential");
      return;
    }
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (body.length > AI_GATEWAY_BRIDGE_MAX_BODY_BYTES) {
      jsonError(res, 413, "Request body too large", "body_too_large");
      return;
    }
    const suffix = segments.length > 2 ? `/${segments.slice(2).join("/")}` : "";
    requestThroughAiGatewayBridge(
      session,
      {
        method: req.method,
        path: `/v1${suffix}${url.search}`,
        headers: forwardedHeaders(req),
        body,
      },
      res,
    );
  });

  return router;
}

export function aiGatewayBridgeBodyErrorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (res.headersSent) {
    next(err);
    return;
  }
  const status = (err as { status?: number; statusCode?: number }).status
    ?? (err as { statusCode?: number }).statusCode;
  if (status === 413) {
    jsonError(res, 413, "Request body too large", "body_too_large");
    return;
  }
  jsonError(res, 400, "Invalid request body", "invalid_body");
}
