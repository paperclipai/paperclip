import { agents, heartbeatRuns } from "@paperclipai/db";
import {
  cacheInvalidationBus,
  installDrizzleTableSettlementHooks,
  publishCacheInvalidation,
} from "./cache-invalidation-bus.js";

const DEFAULT_TTL_MS = 5_000;
const SAFETY_TTL_CAP_MS = 30_000;
const MAX_ENTRIES_PER_BUCKET = 2_000;
const LIVE_DB_PRUNE_INTERVAL = 64;

const AGENT_AUTH_COLUMNS = new Set([
  "companyId",
  "role",
  "status",
  "reportsTo",
  "permissions",
]);

const RUN_POLICY_COLUMNS = new Set([
  "companyId",
  "agentId",
  "contextSnapshot",
]);

type CacheEntry<T> = {
  value: T;
  expiresAt: number;
};

type InFlightEntry<T> = {
  generation: number;
  promise: Promise<T>;
};

type CacheBucket<T> = {
  generation: number;
  entries: Map<string, CacheEntry<T>>;
  inFlight: Map<string, InFlightEntry<T>>;
};

type AuthorizationReadCacheStore = {
  agents: CacheBucket<unknown>;
  runPolicies: CacheBucket<unknown>;
};

const stores = new WeakMap<object, AuthorizationReadCacheStore>();
const hookedAgentDbs = new WeakSet<object>();
const hookedRunDbs = new WeakSet<object>();
const liveDbRefs = new Set<WeakRef<object>>();
const collectedDbRefs = new FinalizationRegistry<WeakRef<object>>((ref) => {
  liveDbRefs.delete(ref);
});
let liveDbInsertsSincePrune = 0;

function pruneDeadDbRefs(): void {
  for (const ref of liveDbRefs) {
    if (ref.deref() === undefined) {
      liveDbRefs.delete(ref);
    }
  }
}

function createBucket<T>(): CacheBucket<T> {
  return {
    generation: 0,
    entries: new Map(),
    inFlight: new Map(),
  };
}

function cacheTtlMs(): number {
  const raw = process.env.PAPERCLIP_AUTHORIZATION_READ_CACHE_TTL_MS?.trim();
  const configured = !raw
    ? DEFAULT_TTL_MS
    : (() => {
        const parsed = Number(raw);
        return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_TTL_MS;
      })();
  if (configured <= 0) return 0;
  return Math.min(configured, SAFETY_TTL_CAP_MS);
}

function isTransactionDb(db: object): boolean {
  return typeof (db as { rollback?: unknown }).rollback === "function";
}

function payloadTouchesAnyColumn(payload: unknown, columns: ReadonlySet<string>): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return true;
  }
  for (const key of Object.keys(payload as Record<string, unknown>)) {
    if (columns.has(key)) return true;
  }
  return false;
}

function clearBucket(bucket: CacheBucket<unknown>): void {
  bucket.generation += 1;
  bucket.entries.clear();
  bucket.inFlight.clear();
}

function getOrCreateStore(db: object): AuthorizationReadCacheStore {
  let store = stores.get(db);
  if (!store) {
    store = {
      agents: createBucket(),
      runPolicies: createBucket(),
    };
    stores.set(db, store);
    const ref = new WeakRef(db);
    liveDbRefs.add(ref);
    collectedDbRefs.register(db, ref);
    liveDbInsertsSincePrune += 1;
    if (liveDbInsertsSincePrune >= LIVE_DB_PRUNE_INTERVAL) {
      liveDbInsertsSincePrune = 0;
      pruneDeadDbRefs();
    }
  }

  installDrizzleTableSettlementHooks(db, {
    watchedTables: new Set([agents]),
    hookedDbs: hookedAgentDbs,
    shouldIgnoreMutation: ({ method, payload }) =>
      method === "update" && !payloadTouchesAnyColumn(payload, AGENT_AUTH_COLUMNS),
    onSettled: ({ companyId, reason }) => {
      clearBucket(store!.agents);
      publishCacheInvalidation(
        {
          scope: "agents",
          ...(companyId ? { companyId } : {}),
          ...(reason ? { reason } : {}),
        },
        { skipLocalSubscribers: true },
      );
    },
  });

  installDrizzleTableSettlementHooks(db, {
    watchedTables: new Set([heartbeatRuns]),
    hookedDbs: hookedRunDbs,
    shouldIgnoreMutation: ({ method, payload }) =>
      method === "insert"
      || (method === "update" && !payloadTouchesAnyColumn(payload, RUN_POLICY_COLUMNS)),
    onSettled: ({ companyId, reason }) => {
      clearBucket(store!.runPolicies);
      publishCacheInvalidation(
        {
          scope: "heartbeat_run_policies",
          ...(companyId ? { companyId } : {}),
          ...(reason ? { reason } : {}),
        },
        { skipLocalSubscribers: true },
      );
    },
  });

  return store;
}

function readFromBucket<T>(
  db: object,
  selectBucket: (store: AuthorizationReadCacheStore) => CacheBucket<T>,
  key: string,
  load: () => Promise<T>,
  options?: { cacheNull?: boolean },
): Promise<T> {
  if (isTransactionDb(db)) return load();
  const ttlMs = cacheTtlMs();
  if (ttlMs <= 0) return load();

  const store = getOrCreateStore(db);
  const bucket = selectBucket(store);
  const now = Date.now();
  const cached = bucket.entries.get(key);
  if (cached) {
    if (cached.expiresAt > now) {
      bucket.entries.delete(key);
      bucket.entries.set(key, cached);
      return Promise.resolve(cached.value);
    }
    bucket.entries.delete(key);
  }

  const existingInFlight = bucket.inFlight.get(key);
  if (existingInFlight && existingInFlight.generation === bucket.generation) {
    return existingInFlight.promise;
  }

  const startGeneration = bucket.generation;
  const cacheNull = options?.cacheNull ?? true;
  const promise = load().then(
    (value) => {
      const currentInFlight = bucket.inFlight.get(key);
      if (currentInFlight?.promise === promise) {
        bucket.inFlight.delete(key);
      }
      if (bucket.generation === startGeneration && (cacheNull || value !== null)) {
        if (bucket.entries.size >= MAX_ENTRIES_PER_BUCKET) {
          const oldest = bucket.entries.keys().next().value;
          if (oldest !== undefined) bucket.entries.delete(oldest);
        }
        bucket.entries.set(key, { value, expiresAt: Date.now() + ttlMs });
      }
      return value;
    },
    (error) => {
      const currentInFlight = bucket.inFlight.get(key);
      if (currentInFlight?.promise === promise) {
        bucket.inFlight.delete(key);
      }
      throw error;
    },
  );

  bucket.inFlight.set(key, { generation: startGeneration, promise });
  return promise;
}

export function readCachedAgentAuthRow<T>(
  db: object,
  agentId: string,
  load: () => Promise<T>,
): Promise<T> {
  return readFromBucket(db, (store) => store.agents as CacheBucket<T>, agentId, load);
}

export function readCachedRunPolicyRow<T>(
  db: object,
  runId: string,
  load: () => Promise<T>,
): Promise<T> {
  return readFromBucket(
    db,
    (store) => store.runPolicies as CacheBucket<T>,
    runId,
    load,
    { cacheNull: false },
  );
}

export function invalidateAuthorizationReadCache(
  db: object,
  kind?: "agents" | "runPolicies",
): void {
  const store = stores.get(db);
  if (!store) return;
  if (!kind || kind === "agents") clearBucket(store.agents);
  if (!kind || kind === "runPolicies") clearBucket(store.runPolicies);
}

cacheInvalidationBus.subscribe("agents", () => {
  for (const ref of liveDbRefs) {
    const db = ref.deref();
    if (!db) {
      liveDbRefs.delete(ref);
      continue;
    }
    const store = stores.get(db);
    if (store) clearBucket(store.agents);
  }
});

cacheInvalidationBus.subscribe("heartbeat_run_policies", () => {
  for (const ref of liveDbRefs) {
    const db = ref.deref();
    if (!db) {
      liveDbRefs.delete(ref);
      continue;
    }
    const store = stores.get(db);
    if (store) clearBucket(store.runPolicies);
  }
});
