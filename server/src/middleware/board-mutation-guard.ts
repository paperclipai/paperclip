import fs from "node:fs";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import express, { type Request, type RequestHandler } from "express";
import { readConfigFile } from "../config-file.js";
import { resolvePaperclipConfigPath } from "../paths.js";
import { applyTrustProxy, parseTrustProxyEnv, type TrustProxyValue } from "./trust-proxy.js";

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

export type TrustProxyPolicy =
  | TrustProxyValue
  | string
  | ((address: string, hop: number) => boolean);

let cachedEnvTrustProxyRaw: string | undefined;
let cachedEnvTrustProxyFn: ((address: string, hop: number) => boolean) | undefined;

function compileTrustProxyValue(
  value: TrustProxyValue | string | undefined,
): ((address: string, hop: number) => boolean) | undefined {
  const normalized = typeof value === "string" ? parseTrustProxyEnv(value) : value;
  if (normalized === undefined || normalized === false) return undefined;
  const compilerApp = express();
  applyTrustProxy(compilerApp, normalized);
  const compiled = compilerApp.get("trust proxy fn");
  return typeof compiled === "function"
    ? (compiled as (address: string, hop: number) => boolean)
    : undefined;
}

function resolveEnvTrustProxyFn(): ((address: string, hop: number) => boolean) | undefined {
  const raw = process.env.TRUST_PROXY;
  if (raw === cachedEnvTrustProxyRaw) return cachedEnvTrustProxyFn;
  cachedEnvTrustProxyRaw = raw;
  try {
    cachedEnvTrustProxyFn = compileTrustProxyValue(parseTrustProxyEnv(raw));
  } catch {
    cachedEnvTrustProxyFn = undefined;
  }
  return cachedEnvTrustProxyFn;
}

function resolveTrustProxyFn(
  req: OriginCheckRequestLike,
  explicitPolicy?: TrustProxyPolicy,
): ((address: string, hop: number) => boolean) | undefined {
  if (typeof explicitPolicy === "function") return explicitPolicy;
  if (explicitPolicy !== undefined) return compileTrustProxyValue(explicitPolicy);
  const appTrustProxy = req.app?.get?.("trust proxy fn");
  if (typeof appTrustProxy === "function") {
    return appTrustProxy as (address: string, hop: number) => boolean;
  }
  // Raw WebSocket `IncomingMessage` upgrades have no Express `req.app`, so fall
  // back to the operator's `TRUST_PROXY` environment policy.
  if (!req.app) return resolveEnvTrustProxyFn();
  return undefined;
}

function parseAllowedHostnamesEnv(raw: string | undefined): string[] | null {
  if (!raw) return null;
  const parsed = raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
  return parsed.length > 0 ? parsed : null;
}

type ResolvedOriginConfig = {
  allowedHostnames: string[];
  publicOrigins: string[];
};

let cachedOriginConfigKey: string | undefined;
let cachedOriginConfig: ResolvedOriginConfig = { allowedHostnames: [], publicOrigins: [] };

function resolveConfiguredOriginPolicy(): ResolvedOriginConfig {
  let configPath = "";
  let configMtime = "";
  try {
    configPath = resolvePaperclipConfigPath();
    if (configPath && fs.existsSync(configPath)) {
      configMtime = String(fs.statSync(configPath).mtimeMs);
    }
  } catch {
    configPath = "";
    configMtime = "";
  }
  const cloudManaged = process.env.PAPERCLIP_CLOUD_MANAGED === "true";
  const cacheKey = cloudManaged
    ? ""
    : [
        configPath,
        configMtime,
        process.env.PAPERCLIP_DEPLOYMENT_MODE ?? "",
        process.env.PAPERCLIP_ALLOWED_HOSTNAMES ?? "\0",
        process.env.PAPERCLIP_AUTH_PUBLIC_BASE_URL ?? "",
        process.env.BETTER_AUTH_URL ?? "",
        process.env.BETTER_AUTH_BASE_URL ?? "",
        process.env.PAPERCLIP_PUBLIC_URL ?? "",
        process.env.PAPERCLIP_MANAGED_RUNTIME_PUBLIC_URL ?? "",
      ].join("|");
  if (cacheKey && cacheKey === cachedOriginConfigKey) return cachedOriginConfig;

  let fileConfig: ReturnType<typeof readConfigFile> = null;
  try {
    fileConfig = readConfigFile();
  } catch {
    fileConfig = null;
  }
  const fromEnv = parseAllowedHostnamesEnv(process.env.PAPERCLIP_ALLOWED_HOSTNAMES);
  const allowedHostnames = Array.from(
    new Set(
      (fromEnv ?? fileConfig?.server?.allowedHostnames ?? [])
        .map((entry) => entry.trim().toLowerCase())
        .filter((entry) => entry.length > 0),
    ),
  );

  // Keep URL-derived origins exact (`scheme://host[:port]`) rather than
  // widening them into port-wildcard `allowedHostnames`: cookies are shared
  // across ports on the same host, so `https://board.example:8443` must not
  // authorize `https://board.example` on port 443.
  const configuredAuthPublicBaseUrl = [
    process.env.PAPERCLIP_AUTH_PUBLIC_BASE_URL,
    process.env.BETTER_AUTH_URL,
    process.env.BETTER_AUTH_BASE_URL,
    process.env.PAPERCLIP_PUBLIC_URL,
    fileConfig?.auth?.publicBaseUrl,
  ].find((value): value is string => typeof value === "string" && value.trim().length > 0)
    ?? process.env.PAPERCLIP_MANAGED_RUNTIME_PUBLIC_URL;
  const publicOrigins = Array.from(
    new Set(
      [
        parseOrigin(process.env.PAPERCLIP_PUBLIC_URL?.trim()),
        parseOrigin(configuredAuthPublicBaseUrl?.trim()),
      ].filter((origin): origin is string => Boolean(origin)),
    ),
  );

  const resolved: ResolvedOriginConfig = { allowedHostnames, publicOrigins };
  if (cacheKey) {
    cachedOriginConfigKey = cacheKey;
    cachedOriginConfig = resolved;
  }
  return resolved;
}

function isTrustedProxyPeer(
  req: OriginCheckRequestLike,
  explicitPolicy?: TrustProxyPolicy,
): boolean {
  const remoteAddress = req.socket?.remoteAddress;
  const trustProxy = resolveTrustProxyFn(req, explicitPolicy);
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
function requestHost(req: OriginCheckRequestLike, explicitPolicy?: TrustProxyPolicy): string | undefined {
  const host = readHeader(req, "host")?.trim();
  if (isTrustedProxyPeer(req, explicitPolicy)) {
    return readHeader(req, "x-forwarded-host")?.split(",")[0]?.trim() || host;
  }
  return host;
}

function isHttpsRequestOrDeployment(
  req: OriginCheckRequestLike,
  publicOrigins: readonly string[],
  explicitPolicy?: TrustProxyPolicy,
): boolean {
  if (publicOrigins.some((origin) => origin.startsWith("https://"))) return true;
  if (req.secure === true || req.socket?.encrypted === true) return true;
  if (isTrustedProxyPeer(req, explicitPolicy)) {
    const forwardedProto = readHeader(req, "x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
    if (forwardedProto === "https") return true;
  }
  return false;
}

function trustedOriginsForRequest(
  req: OriginCheckRequestLike,
  opts?: {
    allowedHostnames?: readonly string[];
    trustProxy?: TrustProxyPolicy;
  },
) {
  const configured = resolveConfiguredOriginPolicy();
  const host = requestHost(req, opts?.trustProxy);
  const httpsRequired = isHttpsRequestOrDeployment(req, configured.publicOrigins, opts?.trustProxy);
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
  // explicitly-configured public/auth base URL origins without widening
  // ports or accepting cleartext `http://` when HTTPS is configured.
  for (const publicOrigin of configured.publicOrigins) {
    if (!httpsRequired || publicOrigin.startsWith("https://")) {
      origins.add(publicOrigin);
    }
  }

  const allowedHostnames = opts?.allowedHostnames ?? configured.allowedHostnames;
  if (allowedHostnames.length > 0) {
    const parsedHost = parseHostHeader(host);
    const portSuffix =
      parsedHost?.port && parsedHost.port !== "80" && parsedHost.port !== "443"
        ? `:${parsedHost.port}`
        : "";
    for (const rawHostname of allowedHostnames) {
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
  opts?: {
    allowedHostnames?: readonly string[];
    trustProxy?: TrustProxyPolicy;
  },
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
export type BoardMutationGuardOptions = {
  allowedHostnames?: readonly string[];
  trustProxy?: TrustProxyPolicy;
};

export function trustedBoardMutationOrigin(
  req: Request,
  opts?: BoardMutationGuardOptions,
): string | null {
  const allowedOrigins = trustedOriginsForRequest(req, opts);
  const origin = parseOrigin(req.header("origin"));
  if (origin && allowedOrigins.has(origin)) return origin;

  const refererOrigin = parseOrigin(req.header("referer"));
  if (refererOrigin && allowedOrigins.has(refererOrigin)) return refererOrigin;

  return null;
}

export function boardMutationGuard(opts?: BoardMutationGuardOptions): RequestHandler {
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

    if (!trustedBoardMutationOrigin(req, opts)) {
      res.status(403).json({ error: "Board mutation requires trusted browser origin" });
      return;
    }

    next();
  };
}
