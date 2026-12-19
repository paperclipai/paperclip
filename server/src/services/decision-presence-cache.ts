import { types as utilTypes } from "node:util";
import { sql } from "drizzle-orm";
import { decisions, type Db } from "@paperclipai/db";
import {
  cacheInvalidationBus,
  installDrizzleTableSettlementHooks,
  publishCacheInvalidation,
} from "./cache-invalidation-bus.js";

const DECISION_PRESENCE_CACHE_TTL_MS = 15_000;
const MAX_COMPANY_DECISION_PRESENCE_ENTRIES = 1024;
const DECISIONS_WATCHED_TABLES = new Set<unknown>([decisions]);

type AnyDecisionEntry = {
  hasAny: boolean;
  expiresAtMs: number;
  peerEpoch: number;
};

type CompanyDecisionFlagEntry = {
  hasRows: boolean;
  expiresAtMs: number;
  peerEpoch: number;
};

type AnyDecisionInFlight = {
  promise: Promise<boolean>;
  version: number;
  peerEpoch: number;
};

type DecisionPresenceCacheState = {
  version: number;
  anyRow: AnyDecisionEntry | null;
  anyRowInFlight: AnyDecisionInFlight | null;
  companyOpen: Map<string, CompanyDecisionFlagEntry>;
};

export type DecisionPresenceCacheToken = {
  version: number;
  peerEpoch: number;
};

let globalDecisionPresencePeerEpoch = 0;
const decisionPresenceCaches = new WeakMap<object, DecisionPresenceCacheState>();
const hookedDecisionPresenceDbs = new WeakSet<object>();

cacheInvalidationBus.subscribe(
  "decisions",
  () => {
    globalDecisionPresencePeerEpoch += 1;
  },
  { includeLocal: false },
);

function isCacheableDrizzleDbHandle(db: unknown): db is Db {
  if (!db || typeof db !== "object" || utilTypes.isProxy(db)) return false;
  try {
    if (!Object.isExtensible(db)) return false;
    if (typeof (db as { rollback?: unknown }).rollback === "function") return false;
    if (!Object.prototype.hasOwnProperty.call(db, "$client")) return false;
    const candidate = db as Record<string, unknown>;
    for (const method of ["insert", "update", "delete", "transaction"] as const) {
      const fn = candidate[method];
      if (typeof fn !== "function" || "mock" in fn) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function setBoundedLruEntry<V>(map: Map<string, V>, key: string, value: V, maxEntries: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, value);
}

function invalidateDecisionPresenceState(
  cache: DecisionPresenceCacheState,
  companyId?: string,
): void {
  cache.version += 1;
  cache.anyRow = null;
  cache.anyRowInFlight = null;
  if (!companyId) {
    cache.companyOpen.clear();
    return;
  }
  cache.companyOpen.delete(companyId);
}

function getDecisionPresenceCache(db: unknown): DecisionPresenceCacheState | null {
  if (!isCacheableDrizzleDbHandle(db)) return null;
  let cache = decisionPresenceCaches.get(db);
  if (!cache) {
    cache = {
      version: 0,
      anyRow: null,
      anyRowInFlight: null,
      companyOpen: new Map(),
    };
    decisionPresenceCaches.set(db, cache);
    const cacheRef = cache;

    installDrizzleTableSettlementHooks(db, {
      watchedTables: DECISIONS_WATCHED_TABLES,
      hookedDbs: hookedDecisionPresenceDbs,
      onSettled: (hint) => {
        invalidateDecisionPresenceState(cacheRef, hint.companyId);
        publishCacheInvalidation({
          scope: "decisions",
          ...(hint.companyId ? { companyId: hint.companyId } : {}),
          ...(hint.reason ? { reason: hint.reason } : {}),
        });
      },
    });
  }
  return cache;
}

/**
 * Eagerly installs Drizzle settlement hooks on real root Db handles so even a
 * write-first replica publishes peer invalidations before any cached read.
 */
export function ensureDecisionPresenceCacheHooks(db: unknown): void {
  getDecisionPresenceCache(db);
}

export function invalidateDecisionPresenceCache(db?: unknown, companyId?: string): void {
  if (!db) {
    globalDecisionPresencePeerEpoch += 1;
    return;
  }
  if (typeof db !== "object") return;
  const cache = decisionPresenceCaches.get(db);
  if (!cache) return;
  invalidateDecisionPresenceState(cache, companyId);
}

export function getDecisionPresenceCacheToken(db: unknown): DecisionPresenceCacheToken | null {
  const cache = getDecisionPresenceCache(db);
  if (!cache) return null;
  return {
    version: cache.version,
    peerEpoch: globalDecisionPresencePeerEpoch,
  };
}

function isFreshAnyRowEmpty(cache: DecisionPresenceCacheState, nowMs: number): boolean {
  const entry = cache.anyRow;
  if (!entry) return false;
  if (entry.peerEpoch !== globalDecisionPresencePeerEpoch || entry.expiresAtMs <= nowMs) {
    cache.anyRow = null;
    return false;
  }
  return !entry.hasAny;
}

/**
 * Returns `false` when the `decisions` table is known to contain zero rows.
 * Fails closed (returns `true`) for transactions, mocks, or proxy handles.
 */
export async function hasAnyDecisionRow(db: Pick<Db, "select">): Promise<boolean> {
  const cache = getDecisionPresenceCache(db);
  if (!cache) return true;

  const nowMs = Date.now();
  const cached = cache.anyRow;
  if (cached) {
    if (cached.peerEpoch === globalDecisionPresencePeerEpoch && cached.expiresAtMs > nowMs) {
      return cached.hasAny;
    }
    cache.anyRow = null;
  }

  const readVersion = cache.version;
  const readPeerEpoch = globalDecisionPresencePeerEpoch;
  if (cache.anyRowInFlight) {
    if (
      cache.anyRowInFlight.version === readVersion &&
      cache.anyRowInFlight.peerEpoch === readPeerEpoch
    ) {
      return cache.anyRowInFlight.promise;
    }
    cache.anyRowInFlight = null;
  }

  let flightEntry: AnyDecisionInFlight;
  const pending = db
    .select({ one: sql<number>`1` })
    .from(decisions)
    .limit(1)
    .then((rows) => {
      const hasAny = rows.length > 0;
      if (cache.version === readVersion && globalDecisionPresencePeerEpoch === readPeerEpoch) {
        cache.anyRow = {
          hasAny,
          expiresAtMs: Date.now() + DECISION_PRESENCE_CACHE_TTL_MS,
          peerEpoch: readPeerEpoch,
        };
      }
      return hasAny;
    })
    .finally(() => {
      if (cache.anyRowInFlight === flightEntry) {
        cache.anyRowInFlight = null;
      }
    });

  flightEntry = { promise: pending, version: readVersion, peerEpoch: readPeerEpoch };
  cache.anyRowInFlight = flightEntry;
  return pending;
}

/**
 * Returns `true` only when `decisions` is known to have zero open rows for
 * `companyId` (either table-wide or company-scoped). Never issues a DB query.
 */
export function isCompanyOpenDecisionsKnownEmpty(db: unknown, companyId: string): boolean {
  const cache = getDecisionPresenceCache(db);
  if (!cache) return false;

  const nowMs = Date.now();
  if (isFreshAnyRowEmpty(cache, nowMs)) return true;

  const entry = cache.companyOpen.get(companyId);
  if (!entry) return false;
  if (entry.peerEpoch !== globalDecisionPresencePeerEpoch || entry.expiresAtMs <= nowMs) {
    cache.companyOpen.delete(companyId);
    return false;
  }
  cache.companyOpen.delete(companyId);
  cache.companyOpen.set(companyId, entry);
  return !entry.hasRows;
}

/**
 * Records that `companyId` had zero open decisions at `token`. Ignored if any
 * local or peer invalidation occurred since `token` was captured.
 */
export function markCompanyOpenDecisionsEmpty(
  db: unknown,
  companyId: string,
  token: DecisionPresenceCacheToken | null,
): void {
  if (!token) return;
  const cache = getDecisionPresenceCache(db);
  if (!cache) return;
  if (cache.version !== token.version || globalDecisionPresencePeerEpoch !== token.peerEpoch) {
    return;
  }
  setBoundedLruEntry(
    cache.companyOpen,
    companyId,
    {
      hasRows: false,
      expiresAtMs: Date.now() + DECISION_PRESENCE_CACHE_TTL_MS,
      peerEpoch: token.peerEpoch,
    },
    MAX_COMPANY_DECISION_PRESENCE_ENTRIES,
  );
}
