import { createHash } from "node:crypto";
import type { Request } from "express";
import { authSessions, authUsers } from "@paperclipai/db";
import {
  cacheInvalidationBus,
  installDrizzleTableSettlementHooks,
  publishCacheInvalidation,
} from "../services/cache-invalidation-bus.js";

export type BetterAuthSessionUser = {
  id: string;
  email?: string | null;
  name?: string | null;
};

export type BetterAuthSessionResult = {
  session: { id: string; userId: string } | null;
  user: BetterAuthSessionUser | null;
};

export type BetterAuthGetSessionApi = {
  getSession?: (input: { headers: Headers }) => Promise<unknown>;
};

export type BetterAuthSessionResolver = {
  api?: BetterAuthGetSessionApi;
};

type BetterAuthSessionCacheEntry = {
  value: BetterAuthSessionResult;
  cacheExpiresAt: number;
  sessionExpiresAtMs: number | null;
};

type BetterAuthSessionInFlightEntry = {
  generation: number;
  promise: Promise<BetterAuthSessionResult | null>;
};

type BetterAuthSessionCacheStore = {
  generation: number;
  cookieNames: ReadonlySet<string> | null;
  entries: Map<string, BetterAuthSessionCacheEntry>;
  inFlight: Map<string, BetterAuthSessionInFlightEntry>;
};

const SESSION_CACHE_TTL_MS = 3_000;
const SESSION_CACHE_MAX_ENTRIES = 1_024;
const LIVE_AUTH_PRUNE_INTERVAL = 64;
const AUTH_SESSIONS_WATCHED_TABLES = new Set<unknown>([authSessions]);
const AUTH_USERS_WATCHED_TABLES = new Set<unknown>([authUsers]);

const sessionCacheStores = new WeakMap<object, BetterAuthSessionCacheStore>();
const liveAuthRefs = new Set<WeakRef<object>>();
const collectedAuthRefs = new FinalizationRegistry<WeakRef<object>>((ref) => {
  liveAuthRefs.delete(ref);
});
let liveAuthInsertsSincePrune = 0;

const hookedAuthSessionsDbs = new WeakSet<object>();
const hookedAuthUsersDbs = new WeakSet<object>();

function pruneDeadAuthRefs(): void {
  for (const ref of liveAuthRefs) {
    if (ref.deref() === undefined) {
      liveAuthRefs.delete(ref);
    }
  }
}

function getSessionCacheStore(auth: object): BetterAuthSessionCacheStore {
  let store = sessionCacheStores.get(auth);
  if (!store) {
    store = {
      generation: 0,
      cookieNames: null,
      entries: new Map(),
      inFlight: new Map(),
    };
    sessionCacheStores.set(auth, store);
    const ref = new WeakRef(auth);
    liveAuthRefs.add(ref);
    collectedAuthRefs.register(auth, ref);
    liveAuthInsertsSincePrune += 1;
    if (liveAuthInsertsSincePrune >= LIVE_AUTH_PRUNE_INTERVAL) {
      liveAuthInsertsSincePrune = 0;
      pruneDeadAuthRefs();
    }
  }
  return store;
}

function invalidateStore(store: BetterAuthSessionCacheStore, userId?: string): void {
  store.generation += 1;
  store.inFlight.clear();
  if (!userId) {
    store.entries.clear();
    return;
  }
  for (const [key, entry] of store.entries) {
    if (entry.value.user?.id === userId || entry.value.session?.userId === userId) {
      store.entries.delete(key);
    }
  }
}

function invalidateAllSessionCacheStores(userId?: string): void {
  for (const ref of liveAuthRefs) {
    const auth = ref.deref();
    if (!auth) {
      liveAuthRefs.delete(ref);
      continue;
    }
    const store = sessionCacheStores.get(auth);
    if (store) {
      invalidateStore(store, userId);
    }
  }
}

for (const scope of ["auth_sessions", "auth_users"] as const) {
  cacheInvalidationBus.subscribe(
    scope,
    (event) => {
      invalidateAllSessionCacheStores(event.userId);
    },
    { includeLocal: true },
  );
}

export function sessionCookieNamesForPrefix(cookiePrefix?: string | null): string[] {
  const prefix = cookiePrefix?.trim() || "better-auth";
  return [`${prefix}.session_token`, `__Secure-${prefix}.session_token`];
}

export function ensureBetterAuthSessionCacheHooks(db: unknown): void {
  if (!db || typeof db !== "object") return;
  installDrizzleTableSettlementHooks(db, {
    watchedTables: AUTH_SESSIONS_WATCHED_TABLES,
    hookedDbs: hookedAuthSessionsDbs,
    onSettled: (hint) => {
      invalidateAllSessionCacheStores();
      publishCacheInvalidation(
        {
          scope: "auth_sessions",
          ...(hint.reason ? { reason: hint.reason } : {}),
        },
        { skipLocalSubscribers: true },
      );
    },
  });
  installDrizzleTableSettlementHooks(db, {
    watchedTables: AUTH_USERS_WATCHED_TABLES,
    hookedDbs: hookedAuthUsersDbs,
    onSettled: (hint) => {
      invalidateAllSessionCacheStores();
      publishCacheInvalidation(
        {
          scope: "auth_users",
          ...(hint.reason ? { reason: hint.reason } : {}),
        },
        { skipLocalSubscribers: true },
      );
    },
  });
}

export function registerBetterAuthSessionCache(
  auth: object,
  options: {
    db?: unknown;
    sessionCookieNames: readonly string[];
  },
): void {
  const store = getSessionCacheStore(auth);
  store.cookieNames = new Set(options.sessionCookieNames);
  if (options.db) {
    ensureBetterAuthSessionCacheHooks(options.db);
  }
}

function resolveAllowedSessionCookieNames(
  store: BetterAuthSessionCacheStore,
  fallbackCookieNames: readonly string[],
): ReadonlySet<string> {
  return store.cookieNames ?? new Set(fallbackCookieNames);
}

function extractSessionTokenCookies(
  rawCookieHeader: string | string[] | null | undefined,
  allowedCookieNames: ReadonlySet<string>,
): string[] {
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
    if (!value || !allowedCookieNames.has(name)) continue;
    pairs.push(`${name}=${value}`);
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

function normalizeAuthRequestPath(req: Request): string {
  const rawUrl = req.originalUrl || req.url || req.path || "";
  const queryIdx = rawUrl.indexOf("?");
  const pathname = queryIdx >= 0 ? rawUrl.slice(0, queryIdx) : rawUrl;
  return pathname.replace(/\/+/g, "/").replace(/\/+$/, "").toLowerCase() || "/";
}

function hasNonEmptyQueryParams(req: Request): boolean {
  const rawUrl = req.originalUrl || req.url || "";
  const queryIdx = rawUrl.indexOf("?");
  if (queryIdx >= 0 && rawUrl.slice(queryIdx + 1).trim().length > 0) {
    return true;
  }
  return Boolean(req.query && Object.keys(req.query).length > 0);
}

function isMutatingAuthGetPath(pathname: string): boolean {
  return /(?:^|\/)(?:callback|exchange|verify(?:-[^/]+)?)(?:\/|$)/.test(pathname);
}

function isSessionControlMutationPath(pathname: string): boolean {
  return /(?:^|\/)(?:sign-out|revoke-session|revoke-sessions|revoke-other-sessions|change-password|set-password|reset-password|delete-user|update-user|unlink-account)(?:\/|$)/.test(
    pathname,
  );
}

export function prepareAuthMutationInvalidation(
  auth: object,
  req: Request,
  fallbackCookieNames: readonly string[],
): {
  onBefore: () => void;
  onAfter: (statusCode: number, succeeded: boolean) => void;
} | null {
  const method = (req.method ?? "GET").toUpperCase();
  const isReadOnlyMethod = method === "GET" || method === "HEAD" || method === "OPTIONS";
  const pathname = normalizeAuthRequestPath(req);
  const isMutatingGet = method === "GET" && isMutatingAuthGetPath(pathname) && hasNonEmptyQueryParams(req);
  if (isReadOnlyMethod && !isMutatingGet) {
    return null;
  }

  const store = getSessionCacheStore(auth);
  const allowedCookieNames = resolveAllowedSessionCookieNames(store, fallbackCookieNames);
  const hasConfiguredCookie = extractSessionTokenCookies(req.headers.cookie, allowedCookieNames).length > 0;
  const isControlMutation = !isReadOnlyMethod && isSessionControlMutationPath(pathname);

  return {
    onBefore: () => {
      if (isMutatingGet || (hasConfiguredCookie && isControlMutation)) {
        invalidateStore(store);
      }
    },
    onAfter: (statusCode: number, succeeded: boolean) => {
      if (isMutatingGet) {
        if (succeeded && statusCode < 400) {
          publishCacheInvalidation({ scope: "auth_sessions" });
        }
        return;
      }
      if (
        (succeeded && statusCode < 400) ||
        (hasConfiguredCookie && isControlMutation && statusCode !== 404 && statusCode !== 429)
      ) {
        publishCacheInvalidation({ scope: "auth_sessions" });
      }
    },
  };
}

export async function resolveCachedBetterAuthSessionFromHeaders(
  auth: BetterAuthSessionResolver,
  headers: Headers,
  options: {
    isLoopback: boolean;
    fallbackCookieNames: readonly string[];
  },
): Promise<BetterAuthSessionResult | null> {
  const api = auth.api;
  const getSession = api?.getSession;
  if (!getSession) return null;

  const store = getSessionCacheStore(auth);
  const allowedCookieNames = resolveAllowedSessionCookieNames(store, options.fallbackCookieNames);
  const sessionCookiePairs = extractSessionTokenCookies(headers.get("cookie"), allowedCookieNames);
  if (sessionCookiePairs.length === 0) {
    const sessionValue = await getSession({ headers });
    const normalized = normalizeBetterAuthSessionValue(sessionValue);
    return normalized ? cloneSessionResult(normalized.result) : null;
  }

  const key = buildSessionCacheKey(options.isLoopback, sessionCookiePairs);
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

  const pending = store.inFlight.get(key);
  if (pending && pending.generation === store.generation) {
    const result = await pending.promise;
    return result ? cloneSessionResult(result) : null;
  }

  const startGeneration = store.generation;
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

      if (normalized.cacheable && store.generation === startGeneration) {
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
    promise,
  });
  const result = await promise;
  return result ? cloneSessionResult(result) : null;
}
