import type { Db } from "@paperclipai/db";
import type { AttentionSummary, AttentionTaskIndex } from "@paperclipai/shared";
import { issuePrivacyMode, type AuthorizationActor } from "./authorization.js";
import { isIdleTaskDrainActive, trackIdleWork } from "./task-admission.js";

export const DEFAULT_ATTENTION_SUMMARY_CACHE_TTL_MS = 5_000;
export const MAX_ATTENTION_SUMMARY_CACHE_TTL_MS = 30_000;
export const DEFAULT_ATTENTION_SUMMARY_SWR_WINDOW_MS = 55_000;
export const MAX_ATTENTION_SUMMARY_SWR_WINDOW_MS = 120_000;
export const DEFAULT_ATTENTION_SUMMARY_SWR_ERROR_BACKOFF_MS = 20_000;
const MAX_SUMMARY_COMPANY_BUCKETS = 256;
const MAX_SUMMARY_ACTORS_PER_COMPANY = 128;
const SUMMARY_DB_PRUNE_INTERVAL = 64;

const SUMMARY_ACTOR_KEY_REGISTRY = {
  type: true,
  userId: true,
  userName: true,
  userEmail: true,
  agentId: true,
  companyId: true,
  companyIds: true,
  sessionId: true,
  memberships: true,
  onBehalfOfMemberships: true,
  isInstanceAdmin: true,
  ignoreInstanceAdmin: true,
  canManageExperimentalSettings: true,
  experimentalFeatureGrants: true,
  supportSession: true,
  keyId: true,
  keyScope: true,
  keyCompanyId: true,
  keyLockedProfile: true,
  keyScopes: true,
  runId: true,
  onBehalfOfUserId: true,
  authorizingUserId: true,
  mcpMutationReceiptId: true,
  identityContextId: true,
  source: true,
} satisfies Record<keyof Express.Request["actor"] | keyof AuthorizationActor, true>;

const KNOWN_SUMMARY_ACTOR_KEYS: ReadonlySet<string> = new Set(Object.keys(SUMMARY_ACTOR_KEY_REGISTRY));

export type CachedSummaryEntry = {
  value: AttentionSummary;
  taskIds: string[] | null;
  cachedAt: number;
  freshUntilMs: number;
  staleUntilMs: number;
  nextSnoozeAtMs: number | null;
  globalGeneration: number;
  companyGeneration: number;
  refreshBackoffUntilMs: number;
};

type LoadedAttentionSummaryPayload = {
  summary: AttentionSummary;
  taskIds: string[] | null;
};

export type InFlightSummaryEntry = {
  globalGeneration: number;
  companyGeneration: number;
  startedAtMs: number;
  includesTaskIds: boolean;
  promise: Promise<LoadedAttentionSummaryPayload>;
};

export type CompanySummaryCacheBucket = {
  generation: number;
  entries: Map<string, CachedSummaryEntry>;
  inFlight: Map<string, InFlightSummaryEntry>;
};

type SummaryClear = { atMs: number; companyId: string | null; cause: string };

const MAX_RECENT_SUMMARY_CLEARS = 64;
const RECENT_SUMMARY_CLEAR_WINDOW_MS = 5_000;
const MAX_REPORTED_SUMMARY_CLEAR_CAUSES = 6;

export type AttentionSummaryCacheStore = {
  hooked: boolean;
  globalGeneration: number;
  recentClears: SummaryClear[];
  byCompanyId: Map<string, CompanySummaryCacheBucket>;
};

const summaryCacheStores = new WeakMap<object, AttentionSummaryCacheStore>();
const summaryLiveDbRefs = new Set<WeakRef<object>>();
const summaryCollectedDbRefs = new FinalizationRegistry<WeakRef<object>>((ref) => {
  summaryLiveDbRefs.delete(ref);
});
let summaryDbInsertsSincePrune = 0;

function pruneDeadSummaryDbRefs(): void {
  for (const ref of summaryLiveDbRefs) {
    if (ref.deref() === undefined) summaryLiveDbRefs.delete(ref);
  }
}

export function isDatabaseTransactionHandle(candidate: unknown): boolean {
  return Boolean(candidate && typeof (candidate as { rollback?: unknown }).rollback === "function");
}

function attentionSummaryCacheTtlMs(): number {
  const raw = process.env.PAPERCLIP_ATTENTION_SUMMARY_CACHE_TTL_MS?.trim();
  const configured = !raw
    ? DEFAULT_ATTENTION_SUMMARY_CACHE_TTL_MS
    : (() => {
        const parsed = Number(raw);
        return Number.isFinite(parsed) ? parsed : DEFAULT_ATTENTION_SUMMARY_CACHE_TTL_MS;
      })();
  if (configured <= 0) return 0;
  return Math.min(configured, MAX_ATTENTION_SUMMARY_CACHE_TTL_MS);
}

function attentionSummarySwrWindowMs(): number {
  const raw = process.env.PAPERCLIP_ATTENTION_SUMMARY_SWR_WINDOW_MS?.trim();
  const configured = !raw
    ? DEFAULT_ATTENTION_SUMMARY_SWR_WINDOW_MS
    : (() => {
        const parsed = Number(raw);
        return Number.isFinite(parsed) ? parsed : DEFAULT_ATTENTION_SUMMARY_SWR_WINDOW_MS;
      })();
  if (configured <= 0) return 0;
  return Math.min(configured, MAX_ATTENTION_SUMMARY_SWR_WINDOW_MS);
}

function invalidateStoreForCompany(store: AttentionSummaryCacheStore, companyId: string | undefined, cause: string): void {
  store.recentClears.push({ atMs: Date.now(), companyId: companyId ?? null, cause });
  if (store.recentClears.length > MAX_RECENT_SUMMARY_CLEARS) store.recentClears.shift();
  if (!companyId) {
    store.globalGeneration += 1;
    for (const bucket of store.byCompanyId.values()) {
      bucket.generation += 1;
      bucket.entries.clear();
      bucket.inFlight.clear();
    }
    store.byCompanyId.clear();
    return;
  }
  const bucket = store.byCompanyId.get(companyId);
  if (!bucket) return;
  bucket.generation += 1;
  bucket.entries.clear();
  bucket.inFlight.clear();
}

export function recentAttentionSummaryClearCauses(db: object, companyId: string): string[] {
  const since = Date.now() - RECENT_SUMMARY_CLEAR_WINDOW_MS;
  const stats = new Map<string, { count: number; lastSeq: number }>();
  const recentClears = summaryCacheStores.get(db)?.recentClears ?? [];
  for (let seq = 0; seq < recentClears.length; seq += 1) {
    const clear = recentClears[seq]!;
    if (clear.atMs < since || (clear.companyId !== null && clear.companyId !== companyId)) continue;
    const label = clear.companyId === null ? `${clear.cause}:all` : clear.cause;
    const existing = stats.get(label);
    if (existing) {
      existing.count += 1;
      existing.lastSeq = seq;
    } else {
      stats.set(label, { count: 1, lastSeq: seq });
    }
  }
  return [...stats.entries()]
    .sort((a, b) => b[1].count - a[1].count || b[1].lastSeq - a[1].lastSeq)
    .slice(0, MAX_REPORTED_SUMMARY_CLEAR_CAUSES)
    .map(([label, { count }]) => `${label}=${count}`);
}

export function invalidateAttentionSummaryCache(targetDb?: Db | object, companyId?: string, cause = "direct"): void {
  if (targetDb && typeof targetDb === "object") {
    const store = summaryCacheStores.get(targetDb);
    if (store) invalidateStoreForCompany(store, companyId, cause);
  }
  for (const ref of summaryLiveDbRefs) {
    const dbRef = ref.deref();
    if (!dbRef) {
      summaryLiveDbRefs.delete(ref);
      continue;
    }
    if (dbRef === targetDb) continue;
    const store = summaryCacheStores.get(dbRef);
    if (store) invalidateStoreForCompany(store, companyId, cause);
  }
}

export function getAttentionSummaryCacheStore(
  db: object,
  onStoreCreate?: (db: object, store: AttentionSummaryCacheStore) => void,
): AttentionSummaryCacheStore {
  let store = summaryCacheStores.get(db);
  if (!store) {
    store = {
      hooked: false,
      globalGeneration: 0,
      recentClears: [],
      byCompanyId: new Map(),
    };
    summaryCacheStores.set(db, store);
    const ref = new WeakRef(db);
    summaryLiveDbRefs.add(ref);
    summaryCollectedDbRefs.register(db, ref);
    summaryDbInsertsSincePrune += 1;
    if (summaryDbInsertsSincePrune >= SUMMARY_DB_PRUNE_INTERVAL) {
      summaryDbInsertsSincePrune = 0;
      pruneDeadSummaryDbRefs();
    }
    onStoreCreate?.(db, store);
  }
  return store;
}

function getOrCreateCompanySummaryBucket(
  store: AttentionSummaryCacheStore,
  companyId: string,
): CompanySummaryCacheBucket {
  let bucket = store.byCompanyId.get(companyId);
  if (bucket) return bucket;
  if (store.byCompanyId.size >= MAX_SUMMARY_COMPANY_BUCKETS) {
    for (const [existingCompanyId, existingBucket] of store.byCompanyId) {
      if (existingBucket.inFlight.size === 0) {
        store.byCompanyId.delete(existingCompanyId);
        if (store.byCompanyId.size < MAX_SUMMARY_COMPANY_BUCKETS) break;
      }
    }
  }
  bucket = {
    generation: 0,
    entries: new Map(),
    inFlight: new Map(),
  };
  store.byCompanyId.set(companyId, bucket);
  return bucket;
}

function canonicalizeCacheKeyValue(value: unknown, depth = 0): unknown {
  if (depth > 8) throw new Error("Summary actor scope depth exceeded");
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Non-finite number in actor scope");
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => canonicalizeCacheKeyValue(entry, depth + 1));
  }
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new Error("Non-plain object in actor scope");
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new Error("Symbol property in actor scope");
    }
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = canonicalizeCacheKeyValue(record[key], depth + 1);
    }
    return sorted;
  }
  throw new Error(`Unsupported value type ${typeof value} in actor scope`);
}

function canonicalizeCompanyMemberships(
  memberships: AuthorizationActor["memberships"],
  companyId: string,
) {
  if (!Array.isArray(memberships)) return null;
  return memberships
    .filter((entry) => entry?.companyId === companyId)
    .map((entry) => ({
      membershipRole: entry.membershipRole ?? null,
      status: entry.status ?? null,
    }))
    .sort((a, b) =>
      `${a.status}:${a.membershipRole}`.localeCompare(`${b.status}:${b.membershipRole}`),
    );
}

export function buildAttentionSummaryCacheKey(
  companyId: string,
  options: { userId?: string | null; actor?: AuthorizationActor; excludeSources?: readonly string[] },
): string | null {
  try {
    const actor = options.actor;
    let canonicalActor: Record<string, unknown> | null = null;
    if (actor !== undefined) {
      if (!actor || typeof actor !== "object" || Array.isArray(actor)) return null;
      if (Object.getOwnPropertySymbols(actor).length > 0) return null;
      for (const key of Object.keys(actor)) {
        if (!KNOWN_SUMMARY_ACTOR_KEYS.has(key)) return null;
      }
      const actorRecord = actor as Express.Request["actor"] & AuthorizationActor;
      canonicalActor = {
        type: actorRecord.type,
        source: actorRecord.source ?? null,
        userId: actorRecord.userId ?? null,
        agentId: actorRecord.agentId ?? null,
        companyId: actorRecord.companyId ?? null,
        isInstanceAdmin: Boolean(actorRecord.isInstanceAdmin),
        ignoreInstanceAdmin: Boolean(actorRecord.ignoreInstanceAdmin),
        supportSession: Boolean(actorRecord.supportSession),
        experimentalFeatureGrants: actorRecord.experimentalFeatureGrants ?? null,
        onBehalfOfUserId: actorRecord.onBehalfOfUserId ?? null,
        authorizingUserId: actorRecord.authorizingUserId ?? null,
        mcpMutationReceiptId: actorRecord.mcpMutationReceiptId ?? null,
        identityContextId: actorRecord.identityContextId ?? null,
        keyId: actorRecord.keyId ?? null,
        keyCompanyId: actorRecord.keyCompanyId ?? null,
        keyLockedProfile: actorRecord.keyLockedProfile ?? null,
        keyScope: canonicalizeCacheKeyValue(actorRecord.keyScope ?? null),
        keyScopes: canonicalizeCacheKeyValue(actorRecord.keyScopes ?? null),
        runId: actorRecord.runId ?? null,
        hasCompanyAccess: Array.isArray(actorRecord.companyIds)
          ? actorRecord.companyIds.includes(companyId)
          : null,
        memberships: canonicalizeCompanyMemberships(actorRecord.memberships, companyId),
        onBehalfOfMemberships: canonicalizeCompanyMemberships(
          actorRecord.onBehalfOfMemberships,
          companyId,
        ),
      };
    }
    return JSON.stringify({
      companyId,
      privacyMode: issuePrivacyMode(),
      userId: options.userId ?? null,
      excludeSources: options.excludeSources ? [...options.excludeSources].sort() : null,
      actor: canonicalActor,
    });
  } catch {
    return null;
  }
}

function pruneCompanySummaryBucket(
  store: AttentionSummaryCacheStore,
  bucket: CompanySummaryCacheBucket,
  nowMs: number,
): void {
  if (bucket.entries.size < MAX_SUMMARY_ACTORS_PER_COMPANY) return;
  for (const [key, entry] of bucket.entries) {
    if (
      entry.staleUntilMs <= nowMs ||
      nowMs < entry.cachedAt ||
      entry.companyGeneration !== bucket.generation ||
      entry.globalGeneration !== store.globalGeneration
    ) {
      bucket.entries.delete(key);
    }
  }
  while (bucket.entries.size >= MAX_SUMMARY_ACTORS_PER_COMPANY) {
    const oldestKey = bucket.entries.keys().next().value;
    if (oldestKey === undefined) break;
    bucket.entries.delete(oldestKey);
  }
}

function splitTaskIndexPayload(loaded: AttentionTaskIndex): LoadedAttentionSummaryPayload {
  if (!Array.isArray(loaded.taskIds)) {
    throw new TypeError("Expected AttentionTaskIndex.taskIds array");
  }
  const { taskIds, ...summaryOnly } = loaded;
  return {
    summary: structuredClone(summaryOnly as AttentionSummary),
    taskIds: [...taskIds],
  };
}

function splitSummaryOnlyPayload(loaded: AttentionSummary): LoadedAttentionSummaryPayload {
  return {
    summary: structuredClone(loaded),
    taskIds: null,
  };
}

function projectCachedPayload(
  summary: AttentionSummary,
  taskIds: string[] | null,
  copyTaskIds: boolean,
): LoadedAttentionSummaryPayload {
  return {
    summary: structuredClone(summary),
    taskIds: copyTaskIds && taskIds !== null ? [...taskIds] : null,
  };
}

function executeAttentionSwrRead(params: {
  db: object;
  companyId: string;
  options: { userId?: string | null; actor?: AuthorizationActor; excludeSources?: readonly string[] };
  requireTaskIds: boolean;
  loaderIncludesTaskIds: boolean;
  copyTaskIds: boolean;
  now?: () => number;
  onStoreCreate?: (db: object, store: AttentionSummaryCacheStore) => void;
  onForegroundLoad?: (clearCauses: string[]) => void;
  loadColdPayload: (callOptions: { background: boolean }) => Promise<LoadedAttentionSummaryPayload>;
}): Promise<LoadedAttentionSummaryPayload> {
  const {
    db,
    companyId,
    options,
    requireTaskIds,
    loaderIncludesTaskIds,
    copyTaskIds,
    now,
    onStoreCreate,
    onForegroundLoad,
    loadColdPayload,
  } = params;
  const ttlMs = attentionSummaryCacheTtlMs();
  const actorCacheKey = ttlMs > 0 && !isDatabaseTransactionHandle(db)
    ? buildAttentionSummaryCacheKey(companyId, options)
    : null;
  if (!actorCacheKey) {
    return loadColdPayload({ background: false }).then((payload) =>
      projectCachedPayload(payload.summary, payload.taskIds, copyTaskIds),
    );
  }
  const store = getAttentionSummaryCacheStore(db, onStoreCreate);
  const bucket = getOrCreateCompanySummaryBucket(store, companyId);
  const nowMs = now?.() ?? Date.now();
  const swrWindowMs = attentionSummarySwrWindowMs();

  const startRefresh = (background: boolean): Promise<LoadedAttentionSummaryPayload> => {
    const startGlobalGeneration = store.globalGeneration;
    const startCompanyGeneration = bucket.generation;
    const promise = loadColdPayload({ background }).then(
      (normalized) => {
        const isCurrentOwner = bucket.inFlight.get(actorCacheKey)?.promise === promise;
        if (isCurrentOwner) {
          bucket.inFlight.delete(actorCacheKey);
        }
        if (
          isCurrentOwner &&
          store.byCompanyId.get(companyId) === bucket &&
          store.globalGeneration === startGlobalGeneration &&
          bucket.generation === startCompanyGeneration
        ) {
          const writeNowMs = now?.() ?? Date.now();
          const baseTimeMs = background ? writeNowMs : nowMs;
          const freshUntilMs = baseTimeMs + ttlMs;
          const staleUntilMs = freshUntilMs + swrWindowMs;
          const nextSnoozeAtMs = normalized.summary.nextSnoozeAt
            ? Date.parse(normalized.summary.nextSnoozeAt)
            : NaN;
          if (staleUntilMs > writeNowMs) {
            pruneCompanySummaryBucket(store, bucket, writeNowMs);
            bucket.entries.set(actorCacheKey, {
              value: structuredClone(normalized.summary),
              taskIds: normalized.taskIds ? [...normalized.taskIds] : null,
              cachedAt: baseTimeMs,
              freshUntilMs,
              staleUntilMs,
              nextSnoozeAtMs: Number.isFinite(nextSnoozeAtMs) ? nextSnoozeAtMs : null,
              globalGeneration: startGlobalGeneration,
              companyGeneration: startCompanyGeneration,
              refreshBackoffUntilMs: 0,
            });
          }
        }
        return normalized;
      },
      (error) => {
        const isCurrentOwner = bucket.inFlight.get(actorCacheKey)?.promise === promise;
        if (isCurrentOwner) {
          bucket.inFlight.delete(actorCacheKey);
        }
        if (background && isCurrentOwner) {
          const currentEntry = bucket.entries.get(actorCacheKey);
          if (
            currentEntry &&
            store.byCompanyId.get(companyId) === bucket &&
            store.globalGeneration === startGlobalGeneration &&
            bucket.generation === startCompanyGeneration &&
            currentEntry.globalGeneration === startGlobalGeneration &&
            currentEntry.companyGeneration === startCompanyGeneration
          ) {
            const failNowMs = now?.() ?? Date.now();
            currentEntry.refreshBackoffUntilMs = failNowMs + DEFAULT_ATTENTION_SUMMARY_SWR_ERROR_BACKOFF_MS;
          }
        }
        throw error;
      },
    );
    bucket.inFlight.set(actorCacheKey, {
      globalGeneration: startGlobalGeneration,
      companyGeneration: startCompanyGeneration,
      startedAtMs: nowMs,
      includesTaskIds: loaderIncludesTaskIds,
      promise,
    });
    if (background) {
      void trackIdleWork(promise).catch(() => undefined);
    }
    return promise;
  };

  let expiredSnoozeAtMs: number | null = null;
  const cached = bucket.entries.get(actorCacheKey);
  if (cached) {
    const generationMatches =
      cached.globalGeneration === store.globalGeneration &&
      cached.companyGeneration === bucket.generation;
    const snoozeValid = cached.nextSnoozeAtMs === null || nowMs < cached.nextSnoozeAtMs;
    if (!snoozeValid) {
      expiredSnoozeAtMs = cached.nextSnoozeAtMs;
    }
    const hasRequiredTaskIds = !requireTaskIds || cached.taskIds !== null;
    if (generationMatches && snoozeValid && nowMs >= cached.cachedAt) {
      if (hasRequiredTaskIds && nowMs < cached.freshUntilMs) {
        return Promise.resolve(projectCachedPayload(cached.value, cached.taskIds, copyTaskIds));
      }
      if (hasRequiredTaskIds && nowMs < cached.staleUntilMs) {
        const pending = bucket.inFlight.get(actorCacheKey);
        const hasCompatibleSameGenInFlight = Boolean(
          pending &&
          pending.globalGeneration === store.globalGeneration &&
          pending.companyGeneration === bucket.generation &&
          (!requireTaskIds || pending.includesTaskIds),
        );
        if (!hasCompatibleSameGenInFlight && !isIdleTaskDrainActive() && nowMs >= cached.refreshBackoffUntilMs) {
          startRefresh(true);
        }
        return Promise.resolve(projectCachedPayload(cached.value, cached.taskIds, copyTaskIds));
      }
    } else {
      bucket.entries.delete(actorCacheKey);
    }
  }

  onForegroundLoad?.(recentAttentionSummaryClearCauses(db, companyId));
  const pending = bucket.inFlight.get(actorCacheKey);
  if (
    pending &&
    pending.globalGeneration === store.globalGeneration &&
    pending.companyGeneration === bucket.generation &&
    (!requireTaskIds || pending.includesTaskIds) &&
    (expiredSnoozeAtMs === null || pending.startedAtMs >= expiredSnoozeAtMs)
  ) {
    return pending.promise.then((payload) =>
      projectCachedPayload(payload.summary, payload.taskIds, copyTaskIds),
    );
  }

  return startRefresh(false).then((payload) =>
    projectCachedPayload(payload.summary, payload.taskIds, copyTaskIds),
  );
}

export async function readAttentionSummaryWithSwr(params: {
  db: object;
  companyId: string;
  options: { userId?: string | null; actor?: AuthorizationActor; excludeSources?: readonly string[] };
  now?: () => number;
  onStoreCreate?: (db: object, store: AttentionSummaryCacheStore) => void;
  onForegroundLoad?: (clearCauses: string[]) => void;
  loadColdSummary: (callOptions: { background: boolean }) => Promise<AttentionSummary>;
}): Promise<AttentionSummary> {
  const payload = await executeAttentionSwrRead({
    db: params.db,
    companyId: params.companyId,
    options: params.options,
    requireTaskIds: false,
    loaderIncludesTaskIds: false,
    copyTaskIds: false,
    now: params.now,
    onStoreCreate: params.onStoreCreate,
    onForegroundLoad: params.onForegroundLoad,
    loadColdPayload: (callOptions) => params.loadColdSummary(callOptions).then(splitSummaryOnlyPayload),
  });
  return payload.summary;
}

export async function readSharedAttentionSummaryWithSwr(params: {
  db: object;
  companyId: string;
  options: { userId?: string | null; actor?: AuthorizationActor; excludeSources?: readonly string[] };
  now?: () => number;
  onStoreCreate?: (db: object, store: AttentionSummaryCacheStore) => void;
  onForegroundLoad?: (clearCauses: string[]) => void;
  loadColdTaskIndex: (callOptions: { background: boolean }) => Promise<AttentionTaskIndex>;
}): Promise<AttentionSummary> {
  const payload = await executeAttentionSwrRead({
    db: params.db,
    companyId: params.companyId,
    options: params.options,
    requireTaskIds: false,
    loaderIncludesTaskIds: true,
    copyTaskIds: false,
    now: params.now,
    onStoreCreate: params.onStoreCreate,
    onForegroundLoad: params.onForegroundLoad,
    loadColdPayload: (callOptions) => params.loadColdTaskIndex(callOptions).then(splitTaskIndexPayload),
  });
  return payload.summary;
}

export async function readAttentionTaskIndexWithSwr(params: {
  db: object;
  companyId: string;
  options: { userId?: string | null; actor?: AuthorizationActor; excludeSources?: readonly string[] };
  now?: () => number;
  onStoreCreate?: (db: object, store: AttentionSummaryCacheStore) => void;
  onForegroundLoad?: (clearCauses: string[]) => void;
  loadColdTaskIndex: (callOptions: { background: boolean }) => Promise<AttentionTaskIndex>;
}): Promise<AttentionTaskIndex> {
  const payload = await executeAttentionSwrRead({
    db: params.db,
    companyId: params.companyId,
    options: params.options,
    requireTaskIds: true,
    loaderIncludesTaskIds: true,
    copyTaskIds: true,
    now: params.now,
    onStoreCreate: params.onStoreCreate,
    onForegroundLoad: params.onForegroundLoad,
    loadColdPayload: (callOptions) => params.loadColdTaskIndex(callOptions).then(splitTaskIndexPayload),
  });
  if (payload.taskIds === null) {
    throw new TypeError("Expected non-null taskIds from taskIndex SWR read");
  }
  return {
    ...payload.summary,
    taskIds: payload.taskIds,
  };
}
