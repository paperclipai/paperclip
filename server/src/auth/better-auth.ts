import type { Request, RequestHandler } from "express";
import { createHash } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { isIP } from "node:net";
import { betterAuth, type Auth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { toNodeHandler } from "better-auth/node";
import type { Db } from "@paperclipai/db";
import {
  authAccounts,
  authSessions,
  authUsers,
  authVerifications,
} from "@paperclipai/db";
import type { Config } from "../config.js";
import { isPasswordAuthDisabled } from "./password-auth-policy.js";
import { resolvePaperclipInstanceId } from "../home-paths.js";
import {
  workspaceLoginHandoffPlugin,
  type WorkspaceHandoffExpectedIdentity,
} from "./workspace-login-handoff-plugin.js";
import {
  normalizeWorkspaceHandoffOrigin,
  resolveWorkspaceHandoffLocalCompanyId,
  resolveWorkspaceHandoffLocalKey,
  resolveWorkspaceHandoffLocalWorkspaceId,
} from "./workspace-login-handoff.js";

export type BetterAuthSessionUser = {
  id: string;
  email?: string | null;
  name?: string | null;
};

export type BetterAuthSessionResult = {
  session: { id: string; userId: string } | null;
  user: BetterAuthSessionUser | null;
};

type BetterAuthGetSessionApi = {
  getSession?: (input: { headers: Headers }) => Promise<unknown>;
};

type BetterAuthHandlerTarget = Extract<Parameters<typeof toNodeHandler>[0], { handler: Auth["handler"] }>;

type BetterAuthSessionResolver = {
  api?: BetterAuthGetSessionApi;
};

type BetterAuthInstance = BetterAuthHandlerTarget & BetterAuthSessionResolver;

const AUTH_COOKIE_PREFIX_FALLBACK = "default";
const AUTH_COOKIE_PREFIX_INVALID_SEGMENTS_RE = /[^a-zA-Z0-9_-]+/g;
export const PAPERCLIP_VERIFIED_CLIENT_IP_HEADER = "x-paperclip-verified-client-ip";
const SESSION_CACHE_TTL_MS = 3_000;
const SESSION_CACHE_MAX_ENTRIES = 1_024;
const SESSION_CACHE_MAX_KEY_GENERATIONS = 4_096;

type BetterAuthSessionCacheEntry = {
  value: BetterAuthSessionResult;
  cacheExpiresAt: number;
  sessionExpiresAtMs: number | null;
};

type BetterAuthSessionInFlightEntry = {
  generation: number;
  keyGeneration: number;
  promise: Promise<BetterAuthSessionResult | null>;
};

type BetterAuthSessionCacheStore = {
  generation: number;
  entries: Map<string, BetterAuthSessionCacheEntry>;
  inFlight: Map<string, BetterAuthSessionInFlightEntry>;
  keyGenerations: Map<string, number>;
};

const sessionCacheStores = new WeakMap<object, BetterAuthSessionCacheStore>();

function getSessionCacheStore(auth: object): BetterAuthSessionCacheStore {
  let store = sessionCacheStores.get(auth);
  if (!store) {
    store = {
      generation: 0,
      entries: new Map(),
      inFlight: new Map(),
      keyGenerations: new Map(),
    };
    sessionCacheStores.set(auth, store);
  }
  return store;
}

function extractSessionTokenCookies(rawCookieHeader: string | string[] | null | undefined): string[] {
  const joined = Array.isArray(rawCookieHeader)
    ? rawCookieHeader.join("; ")
    : rawCookieHeader;
  if (!joined) return [];
  const pairs: string[] = [];
  for (const segment of joined.split(";")) {
    const eqIdx = segment.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = segment.slice(0, eqIdx).trim();
    const value = segment.slice(eqIdx + 1).trim();
    if (!value) continue;
    if (name === "session_token" || name.endsWith(".session_token")) {
      pairs.push(`${name}=${value}`);
    }
  }
  pairs.sort();
  return pairs;
}

function buildSessionCacheKey(isLoopback: boolean, sessionCookiePairs: readonly string[]): string {
  const hash = createHash("sha256");
  hash.update(isLoopback ? "loopback" : "default");
  for (const pair of sessionCookiePairs) {
    hash.update(`\0${Buffer.byteLength(pair)}:${pair}`);
  }
  return hash.digest("hex");
}

function cloneSessionResult(result: BetterAuthSessionResult): BetterAuthSessionResult {
  return {
    session: result.session
      ? { id: result.session.id, userId: result.session.userId }
      : null,
    user: result.user
      ? {
          id: result.user.id,
          email: result.user.email ?? null,
          name: result.user.name ?? null,
        }
      : null,
  };
}

function freezeSessionResult(result: BetterAuthSessionResult): BetterAuthSessionResult {
  if (result.session) Object.freeze(result.session);
  if (result.user) Object.freeze(result.user);
  return Object.freeze(result);
}

function parseSessionExpiresAtMs(expiresAt: unknown): { value: number | null; valid: boolean } {
  if (expiresAt === undefined || expiresAt === null) {
    return { value: null, valid: true };
  }
  if (expiresAt instanceof Date) {
    const ms = expiresAt.getTime();
    return Number.isFinite(ms) ? { value: ms, valid: true } : { value: null, valid: false };
  }
  if (typeof expiresAt === "number") {
    return Number.isFinite(expiresAt) ? { value: expiresAt, valid: true } : { value: null, valid: false };
  }
  if (typeof expiresAt === "string") {
    const ms = Date.parse(expiresAt);
    return Number.isFinite(ms) ? { value: ms, valid: true } : { value: null, valid: false };
  }
  return { value: null, valid: false };
}

function normalizeBetterAuthSessionValue(sessionValue: unknown): {
  result: BetterAuthSessionResult;
  sessionExpiresAtMs: number | null;
  cacheable: boolean;
} | null {
  if (!sessionValue || typeof sessionValue !== "object") return null;

  const value = sessionValue as {
    session?: { id?: string; userId?: string; expiresAt?: unknown } | null;
    user?: { id?: string; email?: string | null; name?: string | null } | null;
  };
  const session = value.session?.id && value.session.userId
    ? { id: value.session.id, userId: value.session.userId }
    : null;
  const user = value.user?.id
    ? {
        id: value.user.id,
        email: value.user.email ?? null,
        name: value.user.name ?? null,
      }
    : null;

  if (!session || !user) return null;
  const parsedExpiry = parseSessionExpiresAtMs(value.session?.expiresAt);
  return {
    result: { session, user },
    sessionExpiresAtMs: parsedExpiry.value,
    cacheable: parsedExpiry.valid,
  };
}

function pruneSessionCacheEntries(store: BetterAuthSessionCacheStore, now: number): void {
  if (store.entries.size < SESSION_CACHE_MAX_ENTRIES) return;
  for (const [entryKey, entry] of store.entries) {
    if (
      entry.cacheExpiresAt <= now ||
      (entry.sessionExpiresAtMs !== null && entry.sessionExpiresAtMs <= now)
    ) {
      store.entries.delete(entryKey);
    }
  }
  while (store.entries.size >= SESSION_CACHE_MAX_ENTRIES) {
    const oldestKey = store.entries.keys().next().value;
    if (oldestKey === undefined) break;
    store.entries.delete(oldestKey);
  }
}

function invalidateAllSessionCache(store: BetterAuthSessionCacheStore): void {
  store.generation += 1;
  store.entries.clear();
  store.inFlight.clear();
  store.keyGenerations.clear();
}

function invalidateSessionCacheForKey(store: BetterAuthSessionCacheStore, key: string): void {
  store.entries.delete(key);
  store.inFlight.delete(key);
  if (!store.keyGenerations.has(key) && store.keyGenerations.size >= SESSION_CACHE_MAX_KEY_GENERATIONS) {
    invalidateAllSessionCache(store);
    return;
  }
  store.keyGenerations.set(key, (store.keyGenerations.get(key) ?? 0) + 1);
}

function normalizeAuthRequestPath(req: Request): string {
  const rawUrl = req.originalUrl || req.url || req.path || "";
  const queryIdx = rawUrl.indexOf("?");
  const pathname = queryIdx >= 0 ? rawUrl.slice(0, queryIdx) : rawUrl;
  return pathname.replace(/\/+/g, "/").replace(/\/+$/, "").toLowerCase() || "/";
}

function isMutatingAuthGetPath(pathname: string): boolean {
  return /(?:^|\/)(?:callback|exchange|verify(?:-[^/]+)?)(?:\/|$)/.test(pathname);
}

function isSignOutAuthPath(pathname: string): boolean {
  return pathname === "/api/auth/sign-out" || pathname === "/sign-out" || pathname.endsWith("/sign-out");
}

function createAuthMutationInvalidator(
  auth: BetterAuthHandlerTarget,
  req: Request,
): (() => void) | null {
  const method = (req.method ?? "GET").toUpperCase();
  const isReadOnlyMethod = method === "GET" || method === "HEAD" || method === "OPTIONS";
  const pathname = normalizeAuthRequestPath(req);
  if (isReadOnlyMethod && !(method === "GET" && isMutatingAuthGetPath(pathname))) {
    return null;
  }

  if (isSignOutAuthPath(pathname)) {
    const sessionCookiePairs = extractSessionTokenCookies(req.headers.cookie);
    if (sessionCookiePairs.length === 0) return null;
    const keys = [
      buildSessionCacheKey(false, sessionCookiePairs),
      buildSessionCacheKey(true, sessionCookiePairs),
    ];
    return () => {
      const store = getSessionCacheStore(auth);
      for (const key of keys) {
        invalidateSessionCacheForKey(store, key);
      }
    };
  }

  return () => {
    const store = getSessionCacheStore(auth);
    invalidateAllSessionCache(store);
  };
}

export function normalizeClientIpForBetterAuth(rawIp: string | undefined | null): string | null {
  if (typeof rawIp !== "string") return null;
  let candidate = rawIp.trim();
  if (!candidate) return null;
  const zoneIdx = candidate.indexOf("%");
  if (zoneIdx > 0) {
    candidate = candidate.slice(0, zoneIdx);
  }
  const v4Mapped = candidate.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (v4Mapped?.[1]) {
    candidate = v4Mapped[1];
  }
  return isIP(candidate) !== 0 ? candidate : null;
}

export function resolveVerifiedClientIpFromRequest(
  req: Pick<Request, "ip" | "socket">,
): string | null {
  return (
    normalizeClientIpForBetterAuth(req.ip)
    ?? normalizeClientIpForBetterAuth(req.socket?.remoteAddress)
  );
}

export function legacyAccountIssuerForCreate(account: { providerId: string; issuer?: unknown }): string | null {
  if (typeof account.issuer === "string" && account.issuer.trim()) return account.issuer;
  return account.providerId === "credential" ? "local:credential" : null;
}

export function deriveAuthCookiePrefix(instanceId = resolvePaperclipInstanceId()): string {
  const scopedInstanceId = instanceId
    .trim()
    .replace(AUTH_COOKIE_PREFIX_INVALID_SEGMENTS_RE, "-")
    .replace(/^-+|-+$/g, "") || AUTH_COOKIE_PREFIX_FALLBACK;
  return `paperclip-${scopedInstanceId}`;
}

export function buildBetterAuthAdvancedOptions(input: { disableSecureCookies: boolean }) {
  return {
    cookiePrefix: deriveAuthCookiePrefix(),
    ...(input.disableSecureCookies ? { useSecureCookies: false } : {}),
    ipAddress: {
      ipAddressHeaders: [PAPERCLIP_VERIFIED_CLIENT_IP_HEADER],
    },
  };
}

export function shouldEnableAuthRateLimit(input: {
  deploymentMode: Config["deploymentMode"];
  deploymentExposure?: Config["deploymentExposure"];
  override?: string | undefined;
}): boolean {
  const override = input.override?.trim().toLowerCase();
  if (override === "true") return true;
  if (override === "false") return false;

  return input.deploymentMode === "authenticated";
}

export function buildBetterAuthRateLimitOptions(input: {
  deploymentMode: Config["deploymentMode"];
  deploymentExposure?: Config["deploymentExposure"];
  override?: string | undefined;
}) {
  return {
    enabled: shouldEnableAuthRateLimit(input),
  };
}

export function shouldDisableSecureAuthCookies(input: {
  deploymentMode: Config["deploymentMode"];
  deploymentExposure?: Config["deploymentExposure"];
  authBaseUrlMode: Config["authBaseUrlMode"];
  authPublicBaseUrl: string | undefined;
  publicUrl?: string | undefined;
  managedRuntimePublicUrl?: string | undefined;
  requestUrl?: string | undefined;
}): boolean {
  const publicUrl = (
    input.publicUrl?.trim() ||
    (input.authBaseUrlMode === "explicit" ? input.authPublicBaseUrl?.trim() : "")
  );
  if (
    input.deploymentMode === "authenticated" &&
    isHttpsUrl(publicUrl) &&
    isHttpsUrl(input.managedRuntimePublicUrl) &&
    isHttpLoopbackUrl(input.requestUrl)
  ) {
    return true;
  }
  if (publicUrl) return publicUrl.startsWith("http://");

  return (
    input.deploymentMode === "authenticated" &&
    (
      (input.deploymentExposure === "private" && input.authBaseUrlMode === "auto") ||
      input.deploymentExposure === undefined
    )
  );
}

function isHttpsUrl(value: string | undefined): boolean {
  if (!value) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "[::1]" ||
    normalized === "::1"
  );
}

function isHttpLoopbackUrl(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" && isLoopbackHostname(url.hostname);
  } catch {
    return false;
  }
}

function requestUrlFromHeaders(headers: Headers): string | undefined {
  const host = headers.get("host")?.trim();
  if (!host) return undefined;

  const forwardedProtocol = headers.get("x-forwarded-proto")?.split(",", 1)[0]?.trim().toLowerCase();
  const protocol = forwardedProtocol === "http" || forwardedProtocol === "https"
    ? forwardedProtocol
    : (() => {
      try {
        return isLoopbackHostname(new URL(`http://${host}`).hostname) ? "http" : "https";
      } catch {
        return "https";
      }
    })();
  return `${protocol}://${host}`;
}

function headersFromNodeHeaders(rawHeaders: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, raw] of Object.entries(rawHeaders)) {
    if (!raw) continue;
    if (Array.isArray(raw)) {
      for (const value of raw) headers.append(key, value);
      continue;
    }
    headers.set(key, raw);
  }
  return headers;
}

function headersFromExpressRequest(req: Request): Headers {
  const headers = headersFromNodeHeaders(req.headers);
  headers.delete(PAPERCLIP_VERIFIED_CLIENT_IP_HEADER);
  const verifiedIp = resolveVerifiedClientIpFromRequest(req);
  if (verifiedIp) {
    headers.set(PAPERCLIP_VERIFIED_CLIENT_IP_HEADER, verifiedIp);
  }
  return headers;
}

export function deriveAuthTrustedOrigins(config: Config, opts?: { listenPort?: number }): string[] {
  const baseUrl = config.authBaseUrlMode === "explicit" ? config.authPublicBaseUrl : undefined;
  const trustedOrigins = new Set<string>();

  if (baseUrl) {
    try {
      trustedOrigins.add(new URL(baseUrl).origin);
    } catch {
      // Better Auth will surface invalid base URL separately.
    }
  }
  if (config.deploymentMode === "authenticated") {
    const port = opts?.listenPort ?? config.port;
    const needsPortVariants = port !== 80 && port !== 443;
    for (const hostname of config.allowedHostnames) {
      const trimmed = hostname.trim().toLowerCase();
      if (!trimmed) continue;
      trustedOrigins.add(`https://${trimmed}`);
      trustedOrigins.add(`http://${trimmed}`);
      if (needsPortVariants) {
        trustedOrigins.add(`https://${trimmed}:${port}`);
        trustedOrigins.add(`http://${trimmed}:${port}`);
      }
    }
  }

  return Array.from(trustedOrigins);
}

/**
 * Identity a managed workspace instance compares an inbound handoff ticket
 * against. Every field comes from persisted configuration or injected runtime
 * identity — never from request headers — so a spoofed `X-Forwarded-Host` or
 * Tailscale identity header cannot retarget a ticket. Returns null when this
 * process was not started as a managed workspace, which leaves the exchange
 * endpoint unregistered.
 */
export function resolveWorkspaceHandoffIdentity(
  config: Config,
  env: NodeJS.ProcessEnv = process.env,
): WorkspaceHandoffExpectedIdentity | null {
  const key = resolveWorkspaceHandoffLocalKey(env);
  if (!key) return null;
  const configuredOrigin =
    normalizeWorkspaceHandoffOrigin(env.PAPERCLIP_PUBLIC_URL)
    ?? (config.authBaseUrlMode === "explicit"
      ? normalizeWorkspaceHandoffOrigin(config.authPublicBaseUrl)
      : null);
  return {
    key,
    instanceId: resolvePaperclipInstanceId(),
    executionWorkspaceId: resolveWorkspaceHandoffLocalWorkspaceId(env),
    companyId: resolveWorkspaceHandoffLocalCompanyId(env),
    origin: configuredOrigin,
  };
}

export function createBetterAuthInstance(db: Db, config: Config, trustedOrigins: string[]): BetterAuthInstance {
  const baseUrl = config.authBaseUrlMode === "explicit" ? config.authPublicBaseUrl : undefined;
  const publicUrl = process.env.PAPERCLIP_PUBLIC_URL?.trim() || baseUrl;
  const managedRuntimePublicUrl = process.env.PAPERCLIP_MANAGED_RUNTIME_PUBLIC_URL?.trim() || undefined;
  const secret = process.env.BETTER_AUTH_SECRET ?? process.env.PAPERCLIP_AGENT_JWT_SECRET;
  if (!secret) {
    throw new Error(
      "BETTER_AUTH_SECRET (or PAPERCLIP_AGENT_JWT_SECRET) must be set. " +
      "For local development, set BETTER_AUTH_SECRET=paperclip-dev-secret in your .env file.",
    );
  }
  const disableSecureCookies = shouldDisableSecureAuthCookies({
    deploymentMode: config.deploymentMode,
    deploymentExposure: config.deploymentExposure,
    authBaseUrlMode: config.authBaseUrlMode,
    authPublicBaseUrl: config.authPublicBaseUrl,
    publicUrl,
  });

  const authConfig = {
    baseURL: baseUrl,
    secret,
    trustedOrigins,
    database: drizzleAdapter(db, {
      provider: "pg",
      schema: {
        user: authUsers,
        session: authSessions,
        account: authAccounts,
        verification: authVerifications,
      },
    }),
    account: {
      additionalFields: {
        issuer: { type: "string" as const, required: false, input: false, returned: false },
      },
    },
    databaseHooks: {
      account: {
        create: {
          before: async (account: { providerId: string; issuer?: unknown }) => ({
            data: { ...account, issuer: legacyAccountIssuerForCreate(account) },
          }),
        },
      },
    },
    emailAndPassword: {
      enabled: !isPasswordAuthDisabled(),
      requireEmailVerification: false,
      disableSignUp: config.authDisableSignUp,
    },
    rateLimit: buildBetterAuthRateLimitOptions({
      deploymentMode: config.deploymentMode,
      deploymentExposure: config.deploymentExposure,
      override: process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED,
    }),
    advanced: buildBetterAuthAdvancedOptions({ disableSecureCookies }),
    // Registered only for a managed workspace instance: the plugin is what makes
    // `Open workspace` password-independent, and a control-plane instance that
    // was never handed a workspace key must not expose the exchange at all.
    ...(resolveWorkspaceHandoffIdentity(config)
      ? {
          plugins: [
            workspaceLoginHandoffPlugin({
              db,
              // Re-resolved per exchange so a hot restart cannot keep validating
              // against an origin the control plane has since republished.
              resolveExpectedIdentity: () =>
                resolveWorkspaceHandoffIdentity(config) ?? {
                  key: null,
                  instanceId: null,
                  executionWorkspaceId: null,
                  companyId: null,
                  origin: null,
                },
            }),
          ],
        }
      : {}),
  };

  if (!baseUrl) {
    delete (authConfig as { baseURL?: string }).baseURL;
  }

  const defaultAuth = betterAuth(authConfig);
  const supportsManagedLoopbackAuth = Boolean(
    !disableSecureCookies &&
    isHttpsUrl(publicUrl) &&
    isHttpsUrl(managedRuntimePublicUrl),
  );
  if (!supportsManagedLoopbackAuth) return defaultAuth;

  // Better Auth fixes both the Secure attribute and the __Secure- name prefix
  // when an instance is created. Keep the public instance unchanged and route
  // only managed HTTP-loopback requests through a cookie-compatible instance.
  const loopbackAuth = betterAuth({
    ...authConfig,
    advanced: buildBetterAuthAdvancedOptions({ disableSecureCookies: true }),
  });
  const cookieSecurityInput = {
    deploymentMode: config.deploymentMode,
    deploymentExposure: config.deploymentExposure,
    authBaseUrlMode: config.authBaseUrlMode,
    authPublicBaseUrl: config.authPublicBaseUrl,
    publicUrl,
    managedRuntimePublicUrl,
  };

  return {
    handler: (request) => {
      const auth = shouldDisableSecureAuthCookies({
        ...cookieSecurityInput,
        requestUrl: request.url,
      }) ? loopbackAuth : defaultAuth;
      return auth.handler(request);
    },
    api: {
      getSession: (input) => {
        const auth = shouldDisableSecureAuthCookies({
          ...cookieSecurityInput,
          requestUrl: requestUrlFromHeaders(input.headers),
        }) ? loopbackAuth : defaultAuth;
        return auth.api.getSession(input);
      },
    },
  };
}

export function createBetterAuthHandler(auth: BetterAuthHandlerTarget): RequestHandler {
  const handler = toNodeHandler(auth);
  return (req, res, next) => {
    for (const key of Object.keys(req.headers)) {
      if (key.toLowerCase() === PAPERCLIP_VERIFIED_CLIENT_IP_HEADER) {
        delete req.headers[key];
      }
    }
    const verifiedIp = resolveVerifiedClientIpFromRequest(req);
    if (verifiedIp) {
      req.headers[PAPERCLIP_VERIFIED_CLIENT_IP_HEADER] = verifiedIp;
    }
    const invalidate = createAuthMutationInvalidator(auth, req);
    if (invalidate) {
      invalidate();
    }
    let handlerPromise: Promise<unknown>;
    try {
      handlerPromise = Promise.resolve(handler(req, res));
    } catch (error) {
      invalidate?.();
      next(error);
      return;
    }
    void handlerPromise
      .finally(() => {
        invalidate?.();
      })
      .catch(next);
  };
}

export async function resolveBetterAuthSessionFromHeaders(
  auth: BetterAuthSessionResolver,
  headers: Headers,
): Promise<BetterAuthSessionResult | null> {
  const api = auth.api;
  const getSession = api?.getSession;
  if (!getSession) return null;

  const sessionCookiePairs = extractSessionTokenCookies(headers.get("cookie"));
  if (sessionCookiePairs.length === 0) {
    const sessionValue = await getSession({ headers });
    const normalized = normalizeBetterAuthSessionValue(sessionValue);
    return normalized ? cloneSessionResult(normalized.result) : null;
  }

  const store = getSessionCacheStore(auth);
  const key = buildSessionCacheKey(isHttpLoopbackUrl(requestUrlFromHeaders(headers)), sessionCookiePairs);
  const readStartTime = Date.now();
  const cached = store.entries.get(key);
  if (cached) {
    if (
      cached.cacheExpiresAt > readStartTime &&
      (cached.sessionExpiresAtMs === null || cached.sessionExpiresAtMs > readStartTime)
    ) {
      store.entries.delete(key);
      store.entries.set(key, cached);
      return cloneSessionResult(cached.value);
    }
    store.entries.delete(key);
  }

  const currentKeyGen = store.keyGenerations.get(key) ?? 0;
  const pending = store.inFlight.get(key);
  if (pending && pending.generation === store.generation && pending.keyGeneration === currentKeyGen) {
    const result = await pending.promise;
    return result ? cloneSessionResult(result) : null;
  }

  const startGeneration = store.generation;
  const startKeyGeneration = currentKeyGen;
  let rawPromise: Promise<unknown>;
  try {
    rawPromise = Promise.resolve(getSession({ headers }));
  } catch (error) {
    rawPromise = Promise.reject(error);
  }

  const promise = rawPromise.then(
    (sessionValue) => {
      if (store.inFlight.get(key)?.promise === promise) {
        store.inFlight.delete(key);
      }
      const normalized = normalizeBetterAuthSessionValue(sessionValue);
      if (!normalized) return null;

      if (
        normalized.cacheable &&
        store.generation === startGeneration &&
        (store.keyGenerations.get(key) ?? 0) === startKeyGeneration
      ) {
        const writeTime = Date.now();
        const sessionExpiresAtMs = normalized.sessionExpiresAtMs;
        if (sessionExpiresAtMs === null || sessionExpiresAtMs > writeTime) {
          const cacheExpiresAt =
            sessionExpiresAtMs !== null
              ? Math.min(readStartTime + SESSION_CACHE_TTL_MS, sessionExpiresAtMs)
              : readStartTime + SESSION_CACHE_TTL_MS;
          if (cacheExpiresAt > writeTime) {
            store.entries.delete(key);
            pruneSessionCacheEntries(store, writeTime);
            store.entries.set(key, {
              value: freezeSessionResult(cloneSessionResult(normalized.result)),
              cacheExpiresAt,
              sessionExpiresAtMs,
            });
          }
        }
      }
      return normalized.result;
    },
    (error) => {
      if (store.inFlight.get(key)?.promise === promise) {
        store.inFlight.delete(key);
      }
      throw error;
    },
  );

  store.inFlight.set(key, {
    generation: startGeneration,
    keyGeneration: startKeyGeneration,
    promise,
  });
  const result = await promise;
  return result ? cloneSessionResult(result) : null;
}

export async function resolveBetterAuthSession(
  auth: BetterAuthSessionResolver,
  req: Request,
): Promise<BetterAuthSessionResult | null> {
  return resolveBetterAuthSessionFromHeaders(auth, headersFromExpressRequest(req));
}
