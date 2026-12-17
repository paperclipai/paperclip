import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import type { Request, RequestHandler } from "express";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const DEFAULT_DEV_ORIGINS = [
  "http://localhost:3100",
  "http://127.0.0.1:3100",
];

function parseOrigin(value: string | undefined) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}`.toLowerCase();
  } catch {
    return null;
  }
}

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value[0];
  return undefined;
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized === "localhost"
    || normalized === "127.0.0.1"
    || normalized === "::1"
    || normalized === "[::1]"
  );
}

function parseHostHeader(host: string | undefined): { hostname: string; port: string } | null {
  if (!host) return null;
  try {
    const parsed = new URL(`http://${host}`);
    return { hostname: parsed.hostname.toLowerCase(), port: parsed.port };
  } catch {
    return null;
  }
}

function isLoopbackHostHeader(host: string | undefined): boolean {
  const parsed = parseHostHeader(host);
  return parsed ? isLoopbackHostname(parsed.hostname) : false;
}

type OriginCheckRequestLike = {
  headers?: IncomingHttpHeaders;
  header?: (name: string) => string | undefined;
  secure?: boolean;
  socket?: { encrypted?: boolean; remoteAddress?: string };
  app?: { get?: (name: string) => unknown };
};

function readHeader(req: OriginCheckRequestLike, name: string): string | undefined {
  if (typeof req.header === "function") return req.header(name);
  const raw = req.headers?.[name.toLowerCase()];
  return firstHeaderValue(raw);
}

function isTrustedProxyPeer(req: OriginCheckRequestLike): boolean {
  const remoteAddress = req.socket?.remoteAddress;
  const trustProxy = req.app?.get?.("trust proxy fn") as
    | ((address: string, hop: number) => boolean)
    | undefined;
  return Boolean(
    remoteAddress
      && typeof trustProxy === "function"
      && trustProxy(remoteAddress, 0),
  );
}

/**
 * Resolve the host used for same-origin checks without letting a direct client
 * promote its own X-Forwarded-Host value into the trusted-origin set. Express
 * compiles the operator's TRUST_PROXY setting into `trust proxy fn`; only a
 * trusted immediate peer may supply the forwarded host.
 */
function requestHost(req: OriginCheckRequestLike): string | undefined {
  const host = readHeader(req, "host")?.trim();
  if (isTrustedProxyPeer(req)) {
    return readHeader(req, "x-forwarded-host")?.split(",")[0]?.trim() || host;
  }
  return host;
}

function isHttpsRequestOrDeployment(req: OriginCheckRequestLike, publicUrlOrigin: string | null): boolean {
  if (publicUrlOrigin?.startsWith("https://")) return true;
  if (req.secure === true || req.socket?.encrypted === true) return true;
  if (isTrustedProxyPeer(req)) {
    const forwardedProto = readHeader(req, "x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
    if (forwardedProto === "https") return true;
  }
  return false;
}

function trustedOriginsForRequest(
  req: OriginCheckRequestLike,
  opts?: { allowedHostnames?: readonly string[] },
) {
  const publicUrl = parseOrigin(process.env.PAPERCLIP_PUBLIC_URL?.trim());
  const host = requestHost(req);
  const httpsRequired = isHttpsRequestOrDeployment(req, publicUrl);
  const origins = new Set<string>();

  if (!httpsRequired && (!host || isLoopbackHostHeader(host))) {
    for (const devOrigin of DEFAULT_DEV_ORIGINS) {
      origins.add(devOrigin.toLowerCase());
    }
  }

  if (host) {
    if (!httpsRequired) {
      origins.add(`http://${host}`.toLowerCase());
    }
    origins.add(`https://${host}`.toLowerCase());
  }

  // Behind some reverse proxies the Host / X-Forwarded-Host header may
  // not match the public URL (for example when TLS terminates at the
  // edge and the inbound Host is an internal service name). Trust the
  // explicitly-configured PAPERCLIP_PUBLIC_URL when it's set.
  if (publicUrl) origins.add(publicUrl);

  if (opts?.allowedHostnames?.length) {
    const parsedHost = parseHostHeader(host);
    const portSuffix =
      parsedHost?.port && parsedHost.port !== "80" && parsedHost.port !== "443"
        ? `:${parsedHost.port}`
        : "";
    for (const rawHostname of opts.allowedHostnames) {
      const hostname = rawHostname.trim().toLowerCase();
      if (!hostname) continue;
      origins.add(`https://${hostname}`);
      if (portSuffix) origins.add(`https://${hostname}${portSuffix}`);
      if (!httpsRequired) {
        origins.add(`http://${hostname}`);
        if (portSuffix) origins.add(`http://${hostname}${portSuffix}`);
      }
    }
  }

  return origins;
}

/**
 * Validate the browser `Origin` header on an authenticated session-cookie
 * WebSocket upgrade against the same origin policy as `boardMutationGuard`.
 */
export function trustedWebSocketUpgradeOrigin(
  req: Pick<IncomingMessage, "headers"> & { socket?: { encrypted?: boolean; remoteAddress?: string } },
  opts?: { allowedHostnames?: readonly string[] },
): string | null {
  const allowedOrigins = trustedOriginsForRequest(req, opts);
  const origin = parseOrigin(firstHeaderValue(req.headers?.origin));
  if (origin && allowedOrigins.has(origin)) return origin;
  return null;
}

/**
 * Return the browser origin only when it is the same origin Paperclip's CSRF
 * guard accepts for this request. Callers may use this as browser-reachability
 * evidence, but must still apply any protocol-specific constraints (for
 * example OAuth requiring HTTPS outside loopback).
 */
export function trustedBoardMutationOrigin(req: Request): string | null {
  const allowedOrigins = trustedOriginsForRequest(req);
  const origin = parseOrigin(req.header("origin"));
  if (origin && allowedOrigins.has(origin)) return origin;

  const refererOrigin = parseOrigin(req.header("referer"));
  if (refererOrigin && allowedOrigins.has(refererOrigin)) return refererOrigin;

  return null;
}

export function boardMutationGuard(): RequestHandler {
  return (req, res, next) => {
    if (SAFE_METHODS.has(req.method.toUpperCase())) {
      next();
      return;
    }

    if (req.actor.type !== "board") {
      next();
      return;
    }

    // Local-trusted mode, board bearer keys, trusted Cloud tenant calls, and
    // signed Cloud control assertions are not browser-session requests.
    // In these modes, origin/referer headers can be absent; do not block those mutations.
    if (
      req.actor.source === "local_implicit"
      || req.actor.source === "board_key"
      || req.actor.source === "mcp_oauth"
      || req.actor.source === "cloud_tenant"
      || req.actor.source === "cloud_control"
    ) {
      next();
      return;
    }

    if (!trustedBoardMutationOrigin(req)) {
      res.status(403).json({ error: "Board mutation requires trusted browser origin" });
      return;
    }

    next();
  };
}
