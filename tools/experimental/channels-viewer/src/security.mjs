import { timingSafeEqual } from "node:crypto";
import os from "node:os";

const MAX_JSON_BODY_BYTES = 256 * 1024;
export const MIN_REMOTE_TOKEN_LENGTH = 16;

export const CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

export function isLoopbackHost(host) {
  if (typeof host !== "string") return false;
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return (
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "0:0:0:0:0:0:0:1" ||
    normalized === "localhost"
  );
}

export function isWildcardHost(host) {
  if (typeof host !== "string") return false;
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "0.0.0.0" || normalized === "::" || normalized === "0:0:0:0:0:0:0:0";
}

export function constantTimeEquals(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function formatHostForHeader(rawHost) {
  const clean = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  return clean.includes(":") ? `[${clean}]` : clean;
}

function addHostWithPort(allowed, rawHost, boundPort) {
  if (!rawHost) return;
  const formatted = formatHostForHeader(rawHost);
  if (boundPort) {
    allowed.add(`${formatted}:${boundPort}`);
    if (boundPort === 80) allowed.add(formatted);
  } else {
    allowed.add(formatted);
  }
}

export function isAllowedViewerHost(hostHeader, boundHost, boundPort, extraAllowedHosts = []) {
  if (typeof hostHeader !== "string" || !hostHeader.trim()) return false;
  const lower = hostHeader.trim().toLowerCase();
  const allowed = new Set();

  addHostWithPort(allowed, boundHost, boundPort);

  if (isLoopbackHost(boundHost) || isWildcardHost(boundHost)) {
    addHostWithPort(allowed, "127.0.0.1", boundPort);
    addHostWithPort(allowed, "localhost", boundPort);
    addHostWithPort(allowed, "::1", boundPort);
  }

  if (isWildcardHost(boundHost)) {
    const interfaces = os.networkInterfaces?.() ?? {};
    for (const entries of Object.values(interfaces)) {
      for (const info of entries ?? []) {
        if (info?.address) addHostWithPort(allowed, info.address, boundPort);
      }
    }
  }

  for (const extra of extraAllowedHosts) {
    if (typeof extra !== "string" || !extra.trim()) continue;
    const trimmed = extra.trim().toLowerCase();
    // Accept either explicit `host:port` or bare `host`
    if (/:\d+$/.test(trimmed)) {
      allowed.add(trimmed);
    } else {
      addHostWithPort(allowed, trimmed, boundPort);
    }
  }

  return allowed.has(lower);
}

export function verifyRemoteAccessToken(authHeader, expectedToken) {
  if (!expectedToken) return true;
  if (typeof authHeader !== "string" || !authHeader.trim()) return false;
  const trimmed = authHeader.trim();

  if (/^bearer\s+/i.test(trimmed)) {
    const candidate = trimmed.replace(/^bearer\s+/i, "").trim();
    return constantTimeEquals(candidate, expectedToken);
  }

  if (/^basic\s+/i.test(trimmed)) {
    const b64 = trimmed.replace(/^basic\s+/i, "").trim();
    try {
      const decoded = Buffer.from(b64, "base64").toString("utf8");
      const colonIdx = decoded.indexOf(":");
      const password = colonIdx >= 0 ? decoded.slice(colonIdx + 1) : decoded;
      return constantTimeEquals(password, expectedToken);
    } catch {
      return false;
    }
  }

  return false;
}

export function validateViewerRequestSecurity(
  req,
  { boundHost, getBoundPort, extraAllowedHosts, remoteToken, csrfToken, requireCsrf },
) {
  const hostHeader = req.headers.host;
  if (!isAllowedViewerHost(hostHeader, boundHost, getBoundPort(), extraAllowedHosts)) {
    return {
      ok: false,
      status: 403,
      code: "invalid_host",
      message: "Rejected request with unexpected Host header.",
    };
  }

  if (remoteToken && !verifyRemoteAccessToken(req.headers.authorization, remoteToken)) {
    return {
      ok: false,
      status: 401,
      code: "remote_auth_required",
      message: "Valid remote access token required.",
      wwwAuthenticate: 'Basic realm="Paperclip Channels Viewer"',
    };
  }

  if (req.headers["sec-fetch-site"] === "cross-site") {
    return {
      ok: false,
      status: 403,
      code: "cross_site_rejected",
      message: "Cross-site requests to /viewer-api are not permitted.",
    };
  }

  const originHeader = req.headers.origin;
  if (originHeader !== undefined) {
    if (originHeader === "null") {
      return {
        ok: false,
        status: 403,
        code: "csrf_rejected",
        message: "Opaque null Origin is not allowed.",
      };
    }
    try {
      const parsedOrigin = new URL(originHeader);
      if (
        (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") ||
        parsedOrigin.host.toLowerCase() !== hostHeader.trim().toLowerCase()
      ) {
        return {
          ok: false,
          status: 403,
          code: "origin_mismatch",
          message: "Origin header does not match viewer Host.",
        };
      }
    } catch {
      return {
        ok: false,
        status: 403,
        code: "origin_mismatch",
        message: "Malformed Origin header.",
      };
    }
  }

  if (requireCsrf) {
    if (req.headers["x-paperclip-viewer-request"] !== "1") {
      return {
        ok: false,
        status: 403,
        code: "csrf_rejected",
        message: "Missing required X-Paperclip-Viewer-Request header.",
      };
    }
    const providedToken = req.headers["x-paperclip-viewer-token"];
    if (typeof providedToken !== "string" || !constantTimeEquals(providedToken, csrfToken)) {
      return {
        ok: false,
        status: 403,
        code: "csrf_rejected",
        message: "Missing or invalid X-Paperclip-Viewer-Token CSRF header.",
      };
    }
  }

  return { ok: true };
}

export async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_JSON_BODY_BYTES) {
      const err = new Error("Request body exceeds 256 KB limit");
      err.status = 413;
      err.code = "payload_too_large";
      throw err;
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      const err = new Error("JSON request body must be an object");
      err.status = 400;
      err.code = "invalid_json";
      throw err;
    }
    return parsed;
  } catch (err) {
    if (err && typeof err === "object" && "code" in err) throw err;
    const syntaxErr = new Error("Malformed JSON request body");
    syntaxErr.status = 400;
    syntaxErr.code = "invalid_json";
    throw syntaxErr;
  }
}

export function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

export function serializeError(err) {
  const status =
    typeof err?.status === "number" && err.status >= 400 && err.status < 600 ? err.status : 500;
  const code = typeof err?.code === "string" && err.code ? err.code : `http_${status}`;
  const message =
    err instanceof Error && err.message ? err.message : "Unexpected viewer server error";
  const next = Array.isArray(err?.next) ? err.next.filter((x) => typeof x === "string") : undefined;
  return {
    status,
    body: { code, message, ...(next && next.length > 0 ? { next } : {}) },
  };
}
