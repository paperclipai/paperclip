import { types as utilTypes } from "node:util";
import { and, eq, gte, inArray, lt, lte, sql } from "drizzle-orm";
import { accountingDb, budgetPolicies, costEvents, type Db } from "@paperclipai/db";
import type { ApiEquivalent } from "@paperclipai/shared";
import {
  cacheInvalidationBus,
  installDrizzleTableSettlementHooks,
  publishCacheInvalidation,
} from "./cache-invalidation-bus.js";

const COST_SPEND_READ_CACHE_TTL_MS = 15_000;
const MAX_BUDGET_LEDGER_ENTRIES = 2048;
const MAX_COMPANY_MONTHLY_SPEND_ENTRIES = 512;
const MAX_AGENT_MONTHLY_SPEND_ENTRIES = 4096;
const MAX_TRACKED_COMPANY_EPOCHS = 2048;

const COST_EVENTS_WATCHED_TABLES = new Set<unknown>([costEvents]);

export type BudgetLedgerSpendPolicy = Pick<
  typeof budgetPolicies.$inferSelect,
  "companyId" | "scopeType" | "scopeId" | "windowKind"
>;

export type BudgetLedgerSpendRequest = {
  policy: BudgetLedgerSpendPolicy;
  window: { start: Date; end: Date };
};

export type CachedBudgetLedgerSpend = {
  ledgerCents: string;
  unpricedEventCount: number;
};

type CacheStamp = {
  globalVersion: number;
  companyVersion: number;
  globalPeerEpoch: number;
  companyPeerEpoch: number;
};

type CachedEntryBase = {
  companyId: string;
  expiresAtMs: number;
  globalPeerEpoch: number;
  companyPeerEpoch: number;
};

type CachedBudgetLedgerEntry = CachedEntryBase & {
  value: CachedBudgetLedgerSpend;
};

type CachedCompanyMonthlySpendEntry = CachedEntryBase & {
  monthSpend: number;
};

type CachedCompanyMonthlyApiEquivalentEntry = CachedEntryBase & {
  value: ApiEquivalent;
};

type CachedAgentMonthlySpendEntry = CachedEntryBase & {
  spentMonthlyCents: number;
};

type InFlightEntry<T> = {
  companyId: string;
  promise: Promise<T>;
  stamp: CacheStamp;
};

type CostSpendReadCacheState = {
  globalVersion: number;
  companyVersions: Map<string, number>;
  budgetLedgerByKey: Map<string, CachedBudgetLedgerEntry>;
  budgetLedgerInFlight: Map<string, InFlightEntry<CachedBudgetLedgerSpend>>;
  companyMonthlySpendByKey: Map<string, CachedCompanyMonthlySpendEntry>;
  companyMonthlySpendInFlight: Map<string, InFlightEntry<number>>;
  companyMonthlyApiEquivalentByKey: Map<string, CachedCompanyMonthlyApiEquivalentEntry>;
  companyMonthlyApiEquivalentInFlight: Map<string, InFlightEntry<ApiEquivalent>>;
  agentMonthlySpendByKey: Map<string, CachedAgentMonthlySpendEntry>;
  agentMonthlySpendInFlight: Map<string, InFlightEntry<number>>;
};

let globalCostEventsPeerEpoch = 0;
const companyCostEventsPeerEpochs = new Map<string, number>();

const costSpendReadCaches = new WeakMap<object, CostSpendReadCacheState>();
const hookedCostEventsDbs = new WeakSet<object>();

function getCompanyPeerEpoch(companyId: string): number {
  return companyCostEventsPeerEpochs.get(companyId) ?? 0;
}

function bumpPeerEpoch(companyId?: string): void {
  if (!companyId) {
    globalCostEventsPeerEpoch += 1;
    companyCostEventsPeerEpochs.clear();
    return;
  }
  const next = (companyCostEventsPeerEpochs.get(companyId) ?? 0) + 1;
  if (companyCostEventsPeerEpochs.has(companyId)) {
    companyCostEventsPeerEpochs.delete(companyId);
  } else if (companyCostEventsPeerEpochs.size >= MAX_TRACKED_COMPANY_EPOCHS) {
    // Evicting a tracked company epoch could allow a stale entry to look fresh;
    // fail closed by bumping the global peer epoch and resetting the map.
    globalCostEventsPeerEpoch += 1;
    companyCostEventsPeerEpochs.clear();
    return;
  }
  companyCostEventsPeerEpochs.set(companyId, next);
}

cacheInvalidationBus.subscribe(
  "cost_events",
  (event, meta) => {
    if (meta.source === "remote") {
      bumpPeerEpoch(event.companyId);
    }
  },
  { includeLocal: false },
);

export function isCacheableCostSpendDbHandle(db: unknown): boolean {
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

function getCompanyVersion(cache: CostSpendReadCacheState, companyId: string): number {
  return cache.companyVersions.get(companyId) ?? 0;
}

function captureStamp(cache: CostSpendReadCacheState, companyId: string): CacheStamp {
  return {
    globalVersion: cache.globalVersion,
    companyVersion: getCompanyVersion(cache, companyId),
    globalPeerEpoch: globalCostEventsPeerEpoch,
    companyPeerEpoch: getCompanyPeerEpoch(companyId),
  };
}

function isStampCurrent(cache: CostSpendReadCacheState, companyId: string, stamp: CacheStamp): boolean {
  return (
    cache.globalVersion === stamp.globalVersion &&
    getCompanyVersion(cache, companyId) === stamp.companyVersion &&
    globalCostEventsPeerEpoch === stamp.globalPeerEpoch &&
    getCompanyPeerEpoch(companyId) === stamp.companyPeerEpoch
  );
}

function isEntryFresh(entry: CachedEntryBase, nowMs: number): boolean {
  return (
    entry.globalPeerEpoch === globalCostEventsPeerEpoch &&
    entry.companyPeerEpoch === getCompanyPeerEpoch(entry.companyId) &&
    entry.expiresAtMs > nowMs
  );
}

function getFreshInFlight<T>(
  cache: CostSpendReadCacheState,
  map: Map<string, InFlightEntry<T>>,
  key: string,
): Promise<T> | null {
  const existing = map.get(key);
  if (!existing) return null;
  if (!isStampCurrent(cache, existing.companyId, existing.stamp)) {
    map.delete(key);
    return null;
  }
  return existing.promise;
}

function invalidateCostEventsState(cache: CostSpendReadCacheState, companyId?: string): void {
  if (!companyId) {
    cache.globalVersion += 1;
    cache.companyVersions.clear();
    cache.budgetLedgerByKey.clear();
    cache.budgetLedgerInFlight.clear();
    cache.companyMonthlySpendByKey.clear();
    cache.companyMonthlySpendInFlight.clear();
    cache.companyMonthlyApiEquivalentByKey.clear();
    cache.companyMonthlyApiEquivalentInFlight.clear();
    cache.agentMonthlySpendByKey.clear();
    cache.agentMonthlySpendInFlight.clear();
    return;
  }

  const nextVersion = (cache.companyVersions.get(companyId) ?? 0) + 1;
  if (cache.companyVersions.has(companyId)) {
    cache.companyVersions.delete(companyId);
    cache.companyVersions.set(companyId, nextVersion);
  } else if (cache.companyVersions.size >= MAX_TRACKED_COMPANY_EPOCHS) {
    cache.globalVersion += 1;
    cache.companyVersions.clear();
  } else {
    cache.companyVersions.set(companyId, nextVersion);
  }

  for (const [key, entry] of cache.budgetLedgerByKey) {
    if (entry.companyId === companyId) cache.budgetLedgerByKey.delete(key);
  }
  for (const [key, entry] of cache.budgetLedgerInFlight) {
    if (entry.companyId === companyId) cache.budgetLedgerInFlight.delete(key);
  }
  for (const [key, entry] of cache.companyMonthlySpendByKey) {
    if (entry.companyId === companyId) cache.companyMonthlySpendByKey.delete(key);
  }
  for (const [key, entry] of cache.companyMonthlySpendInFlight) {
    if (entry.companyId === companyId) cache.companyMonthlySpendInFlight.delete(key);
  }
  for (const [key, entry] of cache.companyMonthlyApiEquivalentByKey) {
    if (entry.companyId === companyId) cache.companyMonthlyApiEquivalentByKey.delete(key);
  }
  for (const [key, entry] of cache.companyMonthlyApiEquivalentInFlight) {
    if (entry.companyId === companyId) cache.companyMonthlyApiEquivalentInFlight.delete(key);
  }
  for (const [key, entry] of cache.agentMonthlySpendByKey) {
    if (entry.companyId === companyId) cache.agentMonthlySpendByKey.delete(key);
  }
  for (const [key, entry] of cache.agentMonthlySpendInFlight) {
    if (entry.companyId === companyId) cache.agentMonthlySpendInFlight.delete(key);
  }
}

function installCostEventsSettlementHooksForHandle(
  targetDb: object,
  localCache?: CostSpendReadCacheState,
): void {
  installDrizzleTableSettlementHooks(targetDb, {
    watchedTables: COST_EVENTS_WATCHED_TABLES,
    hookedDbs: hookedCostEventsDbs,
    // Passing shouldIgnoreMutation ensures transactional inserts also hook `.values(...)`
    // and extract uniform `companyId` for targeted per-company invalidation.
    shouldIgnoreMutation: () => false,
    onSettled: (hint) => {
      if (localCache) {
        invalidateCostEventsState(localCache, hint.companyId);
      }
      // Bump the process-wide epoch so writes on a sibling handle (e.g. `accountingDb(db)`)
      // immediately invalidate cached reads on the main `db` handle at 0ms.
      bumpPeerEpoch(hint.companyId);
      publishCacheInvalidation({
        scope: "cost_events",
        ...(hint.companyId ? { companyId: hint.companyId } : {}),
        ...(hint.reason ? { reason: hint.reason } : {}),
      });
    },
  });
}

function getCostSpendReadCache(db: unknown): CostSpendReadCacheState | null {
  if (!isCacheableCostSpendDbHandle(db)) return null;
  const dbObj = db as object;
  let cache = costSpendReadCaches.get(dbObj);
  if (!cache) {
    cache = {
      globalVersion: 0,
      companyVersions: new Map(),
      budgetLedgerByKey: new Map(),
      budgetLedgerInFlight: new Map(),
      companyMonthlySpendByKey: new Map(),
      companyMonthlySpendInFlight: new Map(),
      companyMonthlyApiEquivalentByKey: new Map(),
      companyMonthlyApiEquivalentInFlight: new Map(),
      agentMonthlySpendByKey: new Map(),
      agentMonthlySpendInFlight: new Map(),
    };
    costSpendReadCaches.set(dbObj, cache);
    installCostEventsSettlementHooksForHandle(dbObj, cache);
  }
  try {
    const acctDb = accountingDb(db as Db);
    if (acctDb && acctDb !== db && isCacheableCostSpendDbHandle(acctDb)) {
      installCostEventsSettlementHooksForHandle(acctDb as object);
    }
  } catch {
    // Non-standard Db handles in unit tests may not have an accounting pool.
  }
  return cache;
}

/**
 * Eagerly installs Drizzle settlement hooks on real root Db handles so even a
 * write-first replica publishes peer invalidations before any cached read.
 */
export function ensureCostSpendReadCacheHooks(db: unknown): void {
  getCostSpendReadCache(db);
}

export function invalidateCostSpendReadCache(db?: unknown, companyId?: string): void {
  if (!db) {
    bumpPeerEpoch(companyId);
    return;
  }
  if (typeof db !== "object") return;
  const cache = costSpendReadCaches.get(db);
  if (!cache) return;
  invalidateCostEventsState(cache, companyId);
}

function buildBudgetLedgerCacheKey(item: BudgetLedgerSpendRequest): string | null {
  const { policy, window } = item;
  if (policy.windowKind === "lifetime") {
    return `${policy.companyId}:${policy.scopeType}:${policy.scopeId}:lifetime`;
  }
  if (policy.windowKind === "calendar_month_utc") {
    return `${policy.companyId}:${policy.scopeType}:${policy.scopeId}:calendar_month_utc:${window.start.toISOString()}:${window.end.toISOString()}`;
  }
  // Rolling windows shift every millisecond with `now`, so do not cache them.
  return null;
}

function cloneLedgerSpend(value: CachedBudgetLedgerSpend): CachedBudgetLedgerSpend {
  return {
    ledgerCents: value.ledgerCents,
    unpricedEventCount: value.unpricedEventCount,
  };
}

export async function readCachedBudgetLedgerSpends(
  db: Db,
  items: readonly BudgetLedgerSpendRequest[],
  fetchUncached: (missing: readonly BudgetLedgerSpendRequest[]) => Promise<CachedBudgetLedgerSpend[]>,
): Promise<CachedBudgetLedgerSpend[]> {
  if (items.length === 0) return [];
  const cache = getCostSpendReadCache(db);
  if (!cache) {
    return fetchUncached(items);
  }

  const nowMs = Date.now();
  const results = new Array<CachedBudgetLedgerSpend | undefined>(items.length);
  const joinedInFlight: Array<{ index: number; promise: Promise<CachedBudgetLedgerSpend> }> = [];

  type PendingFetchItem = {
    request: BudgetLedgerSpendRequest;
    cacheKey: string | null;
    stamp: CacheStamp | null;
    targetIndices: number[];
  };

  const pendingFetches: PendingFetchItem[] = [];
  const pendingByKey = new Map<string, PendingFetchItem>();

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const key = buildBudgetLedgerCacheKey(item);
    if (!key) {
      pendingFetches.push({
        request: item,
        cacheKey: null,
        stamp: null,
        targetIndices: [i],
      });
      continue;
    }

    const cached = cache.budgetLedgerByKey.get(key);
    if (cached) {
      if (isEntryFresh(cached, nowMs)) {
        cache.budgetLedgerByKey.delete(key);
        cache.budgetLedgerByKey.set(key, cached);
        results[i] = cloneLedgerSpend(cached.value);
        continue;
      }
      cache.budgetLedgerByKey.delete(key);
    }

    const inFlight = getFreshInFlight(cache, cache.budgetLedgerInFlight, key);
    if (inFlight) {
      joinedInFlight.push({ index: i, promise: inFlight });
      continue;
    }

    const alreadyQueued = pendingByKey.get(key);
    if (alreadyQueued) {
      alreadyQueued.targetIndices.push(i);
      continue;
    }

    const pendingItem: PendingFetchItem = {
      request: item,
      cacheKey: key,
      stamp: captureStamp(cache, item.policy.companyId),
      targetIndices: [i],
    };
    pendingByKey.set(key, pendingItem);
    pendingFetches.push(pendingItem);
  }

  let batchPromise: Promise<CachedBudgetLedgerSpend[]> | null = null;
  if (pendingFetches.length > 0) {
    batchPromise = fetchUncached(pendingFetches.map((entry) => entry.request)).then((fetched) => {
      const expiresAtMs = Date.now() + COST_SPEND_READ_CACHE_TTL_MS;
      for (let pos = 0; pos < pendingFetches.length; pos += 1) {
        const entry = pendingFetches[pos]!;
        const value = fetched[pos]!;
        if (entry.cacheKey && entry.stamp && isStampCurrent(cache, entry.request.policy.companyId, entry.stamp)) {
          setBoundedLruEntry(
            cache.budgetLedgerByKey,
            entry.cacheKey,
            {
              companyId: entry.request.policy.companyId,
              value: cloneLedgerSpend(value),
              expiresAtMs,
              globalPeerEpoch: entry.stamp.globalPeerEpoch,
              companyPeerEpoch: entry.stamp.companyPeerEpoch,
            },
            MAX_BUDGET_LEDGER_ENTRIES,
          );
        }
      }
      return fetched;
    });

    for (let pos = 0; pos < pendingFetches.length; pos += 1) {
      const entry = pendingFetches[pos]!;
      if (!entry.cacheKey || !entry.stamp) continue;
      const cacheKey = entry.cacheKey;
      let flightEntry: InFlightEntry<CachedBudgetLedgerSpend>;
      const perKeyPromise = batchPromise
        .then((fetched) => fetched[pos]!)
        .finally(() => {
          if (cache.budgetLedgerInFlight.get(cacheKey) === flightEntry) {
            cache.budgetLedgerInFlight.delete(cacheKey);
          }
        });
      // Prevent unhandled rejection if a sibling caller doesn't await this derived promise.
      void perKeyPromise.catch(() => {});
      flightEntry = {
        companyId: entry.request.policy.companyId,
        promise: perKeyPromise,
        stamp: entry.stamp,
      };
      cache.budgetLedgerInFlight.set(cacheKey, flightEntry);
    }
  }

  const [joinedValues, fetchedValues] = await Promise.all([
    joinedInFlight.length > 0
      ? Promise.all(joinedInFlight.map(async ({ index, promise }) => [index, await promise] as const))
      : Promise.resolve([] as Array<readonly [number, CachedBudgetLedgerSpend]>),
    batchPromise ?? Promise.resolve(null),
  ]);

  for (const [index, value] of joinedValues) {
    results[index] = cloneLedgerSpend(value);
  }
  if (fetchedValues) {
    for (let pos = 0; pos < pendingFetches.length; pos += 1) {
      const value = fetchedValues[pos]!;
      for (const index of pendingFetches[pos]!.targetIndices) {
        results[index] = cloneLedgerSpend(value);
      }
    }
  }

  return results as CachedBudgetLedgerSpend[];
}

export async function readCachedCompanyMonthlySpend(
  db: Pick<Db, "select">,
  companyId: string,
  monthStart: Date,
  now: Date,
): Promise<number> {
  const queryMonthSpend = async (): Promise<number> => {
    const [row] = await db
      .select({
        monthSpend: sql<number>`coalesce(sum(${costEvents.costCents}), 0)::double precision`,
      })
      .from(costEvents)
      .where(
        and(
          eq(costEvents.companyId, companyId),
          gte(costEvents.occurredAt, monthStart),
          lte(costEvents.occurredAt, now),
        ),
      );
    return Number(row?.monthSpend ?? 0);
  };

  const cache = getCostSpendReadCache(db);
  if (!cache) {
    return queryMonthSpend();
  }

  const key = `${companyId}:${monthStart.toISOString()}`;
  const nowMs = Date.now();
  const cached = cache.companyMonthlySpendByKey.get(key);
  if (cached) {
    if (isEntryFresh(cached, nowMs)) {
      cache.companyMonthlySpendByKey.delete(key);
      cache.companyMonthlySpendByKey.set(key, cached);
      return cached.monthSpend;
    }
    cache.companyMonthlySpendByKey.delete(key);
  }

  const inFlight = getFreshInFlight(cache, cache.companyMonthlySpendInFlight, key);
  if (inFlight) {
    return inFlight;
  }

  const stamp = captureStamp(cache, companyId);
  let flightEntry: InFlightEntry<number>;
  const pending = queryMonthSpend()
    .then((monthSpend) => {
      if (isStampCurrent(cache, companyId, stamp)) {
        setBoundedLruEntry(
          cache.companyMonthlySpendByKey,
          key,
          {
            companyId,
            monthSpend,
            expiresAtMs: Date.now() + COST_SPEND_READ_CACHE_TTL_MS,
            globalPeerEpoch: stamp.globalPeerEpoch,
            companyPeerEpoch: stamp.companyPeerEpoch,
          },
          MAX_COMPANY_MONTHLY_SPEND_ENTRIES,
        );
      }
      return monthSpend;
    })
    .finally(() => {
      if (cache.companyMonthlySpendInFlight.get(key) === flightEntry) {
        cache.companyMonthlySpendInFlight.delete(key);
      }
    });

  flightEntry = { companyId, promise: pending, stamp };
  cache.companyMonthlySpendInFlight.set(key, flightEntry);
  return pending;
}

export async function readCachedCompanyMonthlyApiEquivalent(
  db: Db,
  companyId: string,
  monthStart: Date,
  fetchUncached: () => Promise<ApiEquivalent>,
): Promise<ApiEquivalent> {
  const cache = getCostSpendReadCache(db);
  if (!cache) return fetchUncached();

  const key = `${companyId}:${monthStart.toISOString()}`;
  const cached = cache.companyMonthlyApiEquivalentByKey.get(key);
  if (cached && isEntryFresh(cached, Date.now())) return cached.value;

  const inFlight = getFreshInFlight(cache, cache.companyMonthlyApiEquivalentInFlight, key);
  if (inFlight) return inFlight;

  const stamp = captureStamp(cache, companyId);
  let flightEntry: InFlightEntry<ApiEquivalent>;
  const pending = fetchUncached()
    .then((value) => {
      if (isStampCurrent(cache, companyId, stamp)) {
        setBoundedLruEntry(
          cache.companyMonthlyApiEquivalentByKey,
          key,
          {
            companyId,
            value,
            expiresAtMs: Date.now() + COST_SPEND_READ_CACHE_TTL_MS,
            globalPeerEpoch: stamp.globalPeerEpoch,
            companyPeerEpoch: stamp.companyPeerEpoch,
          },
          MAX_COMPANY_MONTHLY_SPEND_ENTRIES,
        );
      }
      return value;
    })
    .finally(() => {
      if (cache.companyMonthlyApiEquivalentInFlight.get(key) === flightEntry) {
        cache.companyMonthlyApiEquivalentInFlight.delete(key);
      }
    });

  flightEntry = { companyId, promise: pending, stamp };
  cache.companyMonthlyApiEquivalentInFlight.set(key, flightEntry);
  return pending;
}

export async function readCachedMonthlySpendByAgentIds(
  db: Pick<Db, "select">,
  companyId: string,
  agentIds: readonly string[],
  window: { start: Date; end: Date },
): Promise<Map<string, number>> {
  const uniqueAgentIds = [...new Set(agentIds.filter(Boolean))];
  const result = new Map<string, number>();
  if (uniqueAgentIds.length === 0) return result;

  const queryByAgentIds = async (ids: readonly string[]): Promise<Map<string, number>> => {
    const rows = await db
      .select({
        agentId: costEvents.agentId,
        spentMonthlyCents: sql<number>`coalesce(sum(${costEvents.costCents}), 0)::double precision`,
      })
      .from(costEvents)
      .where(
        and(
          eq(costEvents.companyId, companyId),
          inArray(costEvents.agentId, [...ids]),
          gte(costEvents.occurredAt, window.start),
          lt(costEvents.occurredAt, window.end),
        ),
      )
      .groupBy(costEvents.agentId);
    const map = new Map<string, number>();
    for (const row of rows) {
      if (row.agentId) {
        map.set(row.agentId, Number(row.spentMonthlyCents ?? 0));
      }
    }
    return map;
  };

  const cache = getCostSpendReadCache(db);
  if (!cache) {
    return queryByAgentIds(uniqueAgentIds);
  }

  const nowMs = Date.now();
  const windowKey = `${window.start.toISOString()}:${window.end.toISOString()}`;
  const joinedInFlight: Array<readonly [string, Promise<number>]> = [];
  const missingIds: string[] = [];

  for (const agentId of uniqueAgentIds) {
    const key = `${companyId}:${agentId}:${windowKey}`;
    const cached = cache.agentMonthlySpendByKey.get(key);
    if (cached) {
      if (isEntryFresh(cached, nowMs)) {
        cache.agentMonthlySpendByKey.delete(key);
        cache.agentMonthlySpendByKey.set(key, cached);
        result.set(agentId, cached.spentMonthlyCents);
        continue;
      }
      cache.agentMonthlySpendByKey.delete(key);
    }

    const inFlight = getFreshInFlight(cache, cache.agentMonthlySpendInFlight, key);
    if (inFlight) {
      joinedInFlight.push([agentId, inFlight]);
    } else {
      missingIds.push(agentId);
    }
  }

  let batchPromise: Promise<Map<string, number>> | null = null;
  if (missingIds.length > 0) {
    const stamp = captureStamp(cache, companyId);
    batchPromise = queryByAgentIds(missingIds).then((fetched) => {
      if (isStampCurrent(cache, companyId, stamp)) {
        const expiresAtMs = Date.now() + COST_SPEND_READ_CACHE_TTL_MS;
        for (const agentId of missingIds) {
          const spentMonthlyCents = fetched.get(agentId) ?? 0;
          setBoundedLruEntry(
            cache.agentMonthlySpendByKey,
            `${companyId}:${agentId}:${windowKey}`,
            {
              companyId,
              spentMonthlyCents,
              expiresAtMs,
              globalPeerEpoch: stamp.globalPeerEpoch,
              companyPeerEpoch: stamp.companyPeerEpoch,
            },
            MAX_AGENT_MONTHLY_SPEND_ENTRIES,
          );
        }
      }
      return fetched;
    });

    for (const agentId of missingIds) {
      const key = `${companyId}:${agentId}:${windowKey}`;
      let flightEntry: InFlightEntry<number>;
      const perAgentPromise = batchPromise
        .then((fetched) => fetched.get(agentId) ?? 0)
        .finally(() => {
          if (cache.agentMonthlySpendInFlight.get(key) === flightEntry) {
            cache.agentMonthlySpendInFlight.delete(key);
          }
        });
      void perAgentPromise.catch(() => {});
      flightEntry = { companyId, promise: perAgentPromise, stamp };
      cache.agentMonthlySpendInFlight.set(key, flightEntry);
    }
  }

  const [joinedValues, fetchedValues] = await Promise.all([
    joinedInFlight.length > 0
      ? Promise.all(joinedInFlight.map(async ([agentId, promise]) => [agentId, await promise] as const))
      : Promise.resolve([] as Array<readonly [string, number]>),
    batchPromise ?? Promise.resolve(null),
  ]);

  for (const [agentId, spend] of joinedValues) {
    result.set(agentId, spend);
  }
  if (fetchedValues) {
    for (const agentId of missingIds) {
      result.set(agentId, fetchedValues.get(agentId) ?? 0);
    }
  }

  return result;
}
