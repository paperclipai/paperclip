import { AsyncLocalStorage } from "node:async_hooks";
import type { Db } from "@paperclipai/db";
import {
  authUsers,
  companyMemberships,
  instanceUserRoles,
  principalPermissionGrants,
} from "@paperclipai/db";
import type { PermissionKey, PrincipalType } from "@paperclipai/shared";
import {
  cacheInvalidationBus,
  publishCacheInvalidation,
  type CacheInvalidationEvent,
  type CacheInvalidationScope,
} from "./cache-invalidation-bus.js";

const DEFAULT_TTL_MS = 5_000;
export const MEMBERSHIP_READ_CACHE_SAFETY_TTL_MS = 30_000;
const MAX_ENTRIES_PER_BUCKET = 2_000;
const LIVE_DB_PRUNE_INTERVAL = 64;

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

type MembershipReadCacheStore = {
  hooked: boolean;
  activeMemberships: CacheBucket<unknown>;
  memberships: CacheBucket<unknown>;
  activeUserMemberships: CacheBucket<unknown>;
  cloudTenantMemberships: CacheBucket<unknown>;
  responsibleUserMemberships: CacheBucket<unknown>;
  permissionGrants: CacheBucket<unknown>;
  principalGrants: CacheBucket<unknown>;
  instanceAdmins: CacheBucket<boolean>;
};

export type MembershipCacheInvalidationScope = {
  companyId?: string;
  principalType?: PrincipalType;
  principalId?: string;
  userId?: string;
};

type MutationTableKind = "memberships" | "grants" | "instanceAdmins" | "authUsers";

type ScopedInvalidationContext = {
  db: object;
  scope: MembershipCacheInvalidationScope;
  touched: Set<MutationTableKind>;
  pendingPublish: Set<MutationTableKind>;
};

type MutationHooksTarget = {
  insert?: (table: unknown, ...rest: unknown[]) => unknown;
  update?: (table: unknown, ...rest: unknown[]) => unknown;
  delete?: (table: unknown, ...rest: unknown[]) => unknown;
  transaction?: (callback: (tx: unknown) => unknown, ...rest: unknown[]) => unknown;
};

const stores = new WeakMap<object, MembershipReadCacheStore>();
const liveDbRefs = new Set<WeakRef<object>>();
const collectedDbRefs = new FinalizationRegistry<WeakRef<object>>((ref) => {
  liveDbRefs.delete(ref);
});
let liveDbInsertsSincePrune = 0;
const scopedInvalidations = new AsyncLocalStorage<ScopedInvalidationContext>();

function pruneDeadDbRefs(): void {
  for (const ref of liveDbRefs) {
    if (ref.deref() === undefined) {
      liveDbRefs.delete(ref);
    }
  }
}

export function membershipReadCacheLiveDbCount(): number {
  pruneDeadDbRefs();
  return liveDbRefs.size;
}

function createBucket<T>(): CacheBucket<T> {
  return {
    generation: 0,
    entries: new Map(),
    inFlight: new Map(),
  };
}

function safetyTtlCapMs(): number {
  const raw = process.env.PAPERCLIP_MEMBERSHIP_READ_CACHE_MAX_TTL_MS?.trim();
  if (!raw) return MEMBERSHIP_READ_CACHE_SAFETY_TTL_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : MEMBERSHIP_READ_CACHE_SAFETY_TTL_MS;
}

function cacheTtlMs(): number {
  const raw = process.env.PAPERCLIP_MEMBERSHIP_READ_CACHE_TTL_MS?.trim();
  const configured = !raw
    ? DEFAULT_TTL_MS
    : (() => {
        const parsed = Number(raw);
        return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_TTL_MS;
      })();
  if (configured <= 0) return 0;
  return Math.min(configured, safetyTtlCapMs());
}

export function isDatabaseTransaction(db: unknown): boolean {
  return Boolean(db && typeof (db as { rollback?: unknown }).rollback === "function");
}

function classifyTable(table: unknown): MutationTableKind | null {
  if (table === companyMemberships) return "memberships";
  if (table === principalPermissionGrants) return "grants";
  if (table === instanceUserRoles) return "instanceAdmins";
  if (table === authUsers) return "authUsers";
  return null;
}

function hookThenable(builder: unknown, onSettled: () => void): void {
  if (!builder || typeof builder !== "object") return;
  const target = builder as { then?: (...args: unknown[]) => unknown };
  if (typeof target.then !== "function") return;
  const origThen = target.then;
  Object.defineProperty(target, "then", {
    configurable: true,
    writable: true,
    value(this: unknown, onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
      return origThen.call(
        this,
        (value: unknown) => {
          onSettled();
          return onFulfilled ? onFulfilled(value) : value;
        },
        (err: unknown) => {
          onSettled();
          if (onRejected) return onRejected(err);
          throw err;
        },
      );
    },
  });
}

function hookBuilder(method: "insert" | "update" | "delete", builder: unknown, onSettled: () => void): unknown {
  if (!builder || typeof builder !== "object") return builder;
  if (method === "delete") {
    hookThenable(builder, onSettled);
    return builder;
  }
  const chainMethod = method === "insert" ? "values" : "set";
  const target = builder as Record<string, ((...args: unknown[]) => unknown) | undefined>;
  const origChain = target[chainMethod];
  if (typeof origChain === "function") {
    Object.defineProperty(target, chainMethod, {
      configurable: true,
      writable: true,
      value(this: unknown, ...args: unknown[]) {
        const next = origChain.apply(this, args);
        hookThenable(next, onSettled);
        return next;
      },
    });
  } else {
    hookThenable(builder, onSettled);
  }
  return builder;
}

function invalidateByTableKind(store: MembershipReadCacheStore, kind: MutationTableKind): void {
  if (kind === "memberships") {
    clearBucket(store.activeMemberships);
    clearBucket(store.memberships);
    clearBucket(store.activeUserMemberships);
    clearBucket(store.cloudTenantMemberships);
    clearBucket(store.responsibleUserMemberships);
    return;
  }
  if (kind === "grants") {
    clearBucket(store.permissionGrants);
    clearBucket(store.principalGrants);
    clearBucket(store.cloudTenantMemberships);
    return;
  }
  if (kind === "instanceAdmins") {
    clearBucket(store.instanceAdmins);
    clearBucket(store.cloudTenantMemberships);
    return;
  }
  clearBucket(store.responsibleUserMemberships);
}

function tableKindToBusScope(kind: MutationTableKind): CacheInvalidationScope {
  if (kind === "memberships") return "company_memberships";
  if (kind === "grants") return "principal_permission_grants";
  if (kind === "instanceAdmins") return "instance_user_roles";
  return "auth_users";
}

function publishTableKindInvalidation(
  kind: MutationTableKind,
  scope?: MembershipCacheInvalidationScope,
): void {
  const busScope = tableKindToBusScope(kind);
  if (!scope) {
    publishCacheInvalidation({ scope: busScope });
    return;
  }
  const userId = scope.userId ?? (scope.principalType === "user" ? scope.principalId : undefined);
  if (kind === "instanceAdmins") {
    publishCacheInvalidation({
      scope: busScope,
      ...(userId ? { userId } : {}),
    });
    return;
  }
  publishCacheInvalidation({
    scope: busScope,
    ...(scope.companyId ? { companyId: scope.companyId } : {}),
    ...(scope.principalType ? { principalType: scope.principalType } : {}),
    ...(scope.principalId ? { principalId: scope.principalId } : {}),
    ...(scope.userId ? { userId: scope.userId } : {}),
  });
}

function applyLocalScopedByTableKind(
  store: MembershipReadCacheStore,
  kind: MutationTableKind,
  scope: MembershipCacheInvalidationScope,
): void {
  if (kind === "memberships") {
    applyLocalMembershipInvalidation(store, scope);
    return;
  }
  if (kind === "grants") {
    applyLocalPermissionGrantInvalidation(store, scope);
    return;
  }
  if (kind === "instanceAdmins") {
    const userId = scope.userId ?? (scope.principalType === "user" ? scope.principalId : undefined);
    applyLocalInstanceAdminInvalidation(store, userId);
    return;
  }
  clearBucket(store.responsibleUserMemberships);
}

function flushTableKind(
  db: object,
  store: MembershipReadCacheStore,
  kind: MutationTableKind,
  publish: boolean,
): void {
  const activeScope = scopedInvalidations.getStore();
  if (activeScope && activeScope.db === db) {
    activeScope.touched.add(kind);
    applyLocalScopedByTableKind(store, kind, activeScope.scope);
    if (publish) {
      activeScope.pendingPublish.delete(kind);
      publishTableKindInvalidation(kind, activeScope.scope);
    } else {
      activeScope.pendingPublish.add(kind);
    }
    return;
  }
  invalidateByTableKind(store, kind);
  if (publish) {
    publishTableKindInvalidation(kind);
  }
}

export async function withScopedMembershipCacheInvalidation<T>(
  db: object,
  scope: MembershipCacheInvalidationScope,
  work: () => Promise<T>,
): Promise<T> {
  if (!db || typeof db !== "object" || isDatabaseTransaction(db)) return work();
  getStore(db);
  const context: ScopedInvalidationContext = {
    db,
    scope,
    touched: new Set(),
    pendingPublish: new Set(),
  };
  return scopedInvalidations.run(context, async () => {
    try {
      return await work();
    } finally {
      const store = stores.get(db);
      if (store) {
        for (const kind of context.touched) {
          applyLocalScopedByTableKind(store, kind, scope);
        }
      }
      for (const kind of context.pendingPublish) {
        publishTableKindInvalidation(kind, scope);
      }
      context.pendingPublish.clear();
    }
  });
}

function installMutationHooks(db: object, store: MembershipReadCacheStore): void {
  if (store.hooked || !Object.isExtensible(db)) return;
  store.hooked = true;
  const target = db as MutationHooksTarget;

  for (const method of ["insert", "update", "delete"] as const) {
    const orig = target[method];
    if (typeof orig !== "function") continue;
    const bound = orig.bind(db);
    try {
      Object.defineProperty(target, method, {
        configurable: true,
        writable: true,
        value(table: unknown, ...rest: unknown[]) {
          const kind = classifyTable(table);
          const builder = bound(table, ...rest);
          if (!kind || (kind === "authUsers" && method !== "delete")) return builder;
          // 0ms synchronous local flush before query executes; broadcast to peers on settlement.
          flushTableKind(db, store, kind, false);
          return hookBuilder(method, builder, () => flushTableKind(db, store, kind, true));
        },
      });
    } catch {
      return;
    }
  }

  const origTransaction = target.transaction;
  if (typeof origTransaction === "function") {
    const boundTransaction = origTransaction.bind(db);
    try {
      Object.defineProperty(target, "transaction", {
        configurable: true,
        writable: true,
        value(callback: (tx: unknown) => unknown, ...rest: unknown[]) {
          const touched = new Set<MutationTableKind>();
          const activeScope = scopedInvalidations.getStore();
          const matchingScope = activeScope && activeScope.db === db ? activeScope : null;
          const wrapTx = (tx: unknown): unknown => {
            if (!tx || typeof tx !== "object" || !Object.isExtensible(tx)) return tx;
            const txTarget = tx as MutationHooksTarget;
            for (const method of ["insert", "update", "delete"] as const) {
              const origTxMethod = txTarget[method];
              if (typeof origTxMethod !== "function") continue;
              const boundTxMethod = origTxMethod.bind(tx);
              try {
                Object.defineProperty(txTarget, method, {
                  configurable: true,
                  writable: true,
                  value(table: unknown, ...args: unknown[]) {
                    const kind = classifyTable(table);
                    if (kind && (kind !== "authUsers" || method === "delete")) {
                      touched.add(kind);
                      matchingScope?.touched.add(kind);
                      matchingScope?.pendingPublish.add(kind);
                    }
                    return boundTxMethod(table, ...args);
                  },
                });
              } catch {
                break;
              }
            }
            const origNestedTx = txTarget.transaction;
            if (typeof origNestedTx === "function") {
              const boundNestedTx = origNestedTx.bind(tx);
              try {
                Object.defineProperty(txTarget, "transaction", {
                  configurable: true,
                  writable: true,
                  value(nestedCallback: (nestedTx: unknown) => unknown, ...nestedRest: unknown[]) {
                    return boundNestedTx((nestedTx) => nestedCallback(wrapTx(nestedTx)), ...nestedRest);
                  },
                });
              } catch {
                return tx;
              }
            }
            return tx;
          };

          const flushTouched = () => {
            for (const kind of touched) {
              if (matchingScope) {
                applyLocalScopedByTableKind(store, kind, matchingScope.scope);
                matchingScope.pendingPublish.delete(kind);
                publishTableKindInvalidation(kind, matchingScope.scope);
              } else {
                invalidateByTableKind(store, kind);
                publishTableKindInvalidation(kind);
              }
            }
          };

          const result = boundTransaction((tx) => callback(wrapTx(tx)), ...rest);
          return Promise.resolve(result).then(
            (resolved) => {
              flushTouched();
              return resolved;
            },
            (error) => {
              flushTouched();
              throw error;
            },
          );
        },
      });
    } catch {
      return;
    }
  }
}

function getStore(db: object): MembershipReadCacheStore {
  let store = stores.get(db);
  if (!store) {
    store = {
      hooked: false,
      activeMemberships: createBucket(),
      memberships: createBucket(),
      activeUserMemberships: createBucket(),
      cloudTenantMemberships: createBucket(),
      responsibleUserMemberships: createBucket(),
      permissionGrants: createBucket(),
      principalGrants: createBucket(),
      instanceAdmins: createBucket(),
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
    installMutationHooks(db, store);
  }
  return store;
}

export function ensureMembershipReadCacheHooks(db: object): void {
  if (!db || typeof db !== "object" || isDatabaseTransaction(db)) return;
  getStore(db);
}

function clearBucket<T>(bucket: CacheBucket<T>): void {
  bucket.generation += 1;
  bucket.entries.clear();
  bucket.inFlight.clear();
}

function deleteMatchingKeys<T>(bucket: CacheBucket<T>, predicate: (key: string) => boolean): void {
  bucket.generation += 1;
  for (const key of bucket.entries.keys()) {
    if (predicate(key)) bucket.entries.delete(key);
  }
  for (const key of bucket.inFlight.keys()) {
    if (predicate(key)) bucket.inFlight.delete(key);
  }
}

function deleteExactKey<T>(bucket: CacheBucket<T>, key: string): void {
  bucket.generation += 1;
  bucket.entries.delete(key);
  bucket.inFlight.delete(key);
}

function pruneBucket<T>(bucket: CacheBucket<T>, now: number): void {
  if (bucket.entries.size < MAX_ENTRIES_PER_BUCKET) return;
  for (const [key, entry] of bucket.entries) {
    if (entry.expiresAt <= now) bucket.entries.delete(key);
  }
  while (bucket.entries.size >= MAX_ENTRIES_PER_BUCKET) {
    const oldestKey = bucket.entries.keys().next().value;
    if (oldestKey === undefined) break;
    bucket.entries.delete(oldestKey);
  }
}

function readFromBucket<T>(
  db: object,
  selectBucket: (store: MembershipReadCacheStore) => CacheBucket<T>,
  key: string,
  load: () => Promise<T>,
): Promise<T> {
  if (!db || typeof db !== "object" || isDatabaseTransaction(db)) return load();
  const ttlMs = cacheTtlMs();
  if (ttlMs <= 0) return load();

  const store = getStore(db);
  const bucket = selectBucket(store);
  const readStartTime = Date.now();
  const cached = bucket.entries.get(key);
  if (cached) {
    if (cached.expiresAt > readStartTime) return Promise.resolve(cached.value);
    bucket.entries.delete(key);
  }

  const pending = bucket.inFlight.get(key);
  if (pending && pending.generation === bucket.generation) {
    return pending.promise;
  }

  const startGeneration = bucket.generation;
  const promise = load().then(
    (value) => {
      if (bucket.inFlight.get(key)?.promise === promise) {
        bucket.inFlight.delete(key);
      }
      if (bucket.generation === startGeneration) {
        const writeTime = Date.now();
        const expiresAt = readStartTime + ttlMs;
        if (expiresAt > writeTime) {
          pruneBucket(bucket, writeTime);
          bucket.entries.set(key, { value, expiresAt });
        }
      }
      return value;
    },
    (error) => {
      if (bucket.inFlight.get(key)?.promise === promise) {
        bucket.inFlight.delete(key);
      }
      throw error;
    },
  );

  bucket.inFlight.set(key, { generation: startGeneration, promise });
  return promise;
}

export function readCachedActiveMembership<T>(
  db: object,
  input: { companyId: string; principalType: PrincipalType; principalId: string },
  load: () => Promise<T>,
): Promise<T> {
  const key = `${input.companyId}\0${input.principalType}\0${input.principalId}`;
  return readFromBucket(db, (store) => store.activeMemberships as CacheBucket<T>, key, load);
}

export function readCachedMembership<T>(
  db: object,
  input: { companyId: string; principalType: PrincipalType; principalId: string },
  load: () => Promise<T>,
): Promise<T> {
  const key = `${input.companyId}\0${input.principalType}\0${input.principalId}`;
  return readFromBucket(db, (store) => store.memberships as CacheBucket<T>, key, load);
}

export function readCachedActiveUserCompanyMemberships<T>(
  db: object,
  userId: string,
  load: () => Promise<T>,
): Promise<T> {
  return readFromBucket(db, (store) => store.activeUserMemberships as CacheBucket<T>, userId, load);
}

export function readCachedCloudTenantMembershipsWithStaleAdmin<T>(
  db: object,
  userId: string,
  load: () => Promise<T>,
): Promise<T> {
  return readFromBucket(db, (store) => store.cloudTenantMemberships as CacheBucket<T>, userId, load);
}

export function readCachedResponsibleUserMemberships<T>(
  db: object,
  input: { companyId: string; userId: string },
  load: () => Promise<T>,
): Promise<T> {
  const key = `${input.companyId}\0${input.userId}`;
  return readFromBucket(db, (store) => store.responsibleUserMemberships as CacheBucket<T>, key, load);
}

export function readCachedPermissionGrant<T>(
  db: object,
  input: { companyId: string; principalType: PrincipalType; principalId: string; permissionKey: PermissionKey },
  load: () => Promise<T>,
): Promise<T> {
  const key = `${input.companyId}\0${input.principalType}\0${input.principalId}\0${input.permissionKey}`;
  return readFromBucket(db, (store) => store.permissionGrants as CacheBucket<T>, key, load);
}

export function readCachedPrincipalGrants<T>(
  db: object,
  input: { companyId: string; principalType: PrincipalType; principalId: string },
  load: () => Promise<T>,
): Promise<T> {
  const key = `${input.companyId}\0${input.principalType}\0${input.principalId}`;
  return readFromBucket(db, (store) => store.principalGrants as CacheBucket<T>, key, load);
}

export function readCachedInstanceAdmin(
  db: object,
  userId: string,
  load: () => Promise<boolean>,
): Promise<boolean> {
  return readFromBucket(db, (store) => store.instanceAdmins, userId, load);
}

function applyLocalMembershipInvalidation(
  store: MembershipReadCacheStore,
  scope?: MembershipCacheInvalidationScope,
): void {
  if (!scope || (!scope.companyId && !scope.principalId && !scope.userId)) {
    invalidateByTableKind(store, "memberships");
    return;
  }

  const userId = scope.userId ?? (scope.principalType === "user" ? scope.principalId : undefined);

  if (scope.companyId && scope.principalType && scope.principalId) {
    const exactKey = `${scope.companyId}\0${scope.principalType}\0${scope.principalId}`;
    deleteExactKey(store.activeMemberships, exactKey);
    deleteExactKey(store.memberships, exactKey);
  } else if (scope.companyId && userId) {
    const exactKey = `${scope.companyId}\0user\0${userId}`;
    deleteExactKey(store.activeMemberships, exactKey);
    deleteExactKey(store.memberships, exactKey);
  } else if (scope.companyId) {
    const prefix = `${scope.companyId}\0`;
    deleteMatchingKeys(store.activeMemberships, (key) => key.startsWith(prefix));
    deleteMatchingKeys(store.memberships, (key) => key.startsWith(prefix));
  } else if (userId) {
    const suffix = `\0user\0${userId}`;
    deleteMatchingKeys(store.activeMemberships, (key) => key.endsWith(suffix));
    deleteMatchingKeys(store.memberships, (key) => key.endsWith(suffix));
  } else {
    clearBucket(store.activeMemberships);
    clearBucket(store.memberships);
  }

  if (userId) {
    deleteExactKey(store.activeUserMemberships, userId);
    deleteExactKey(store.cloudTenantMemberships, userId);
    if (scope.companyId) {
      deleteExactKey(store.responsibleUserMemberships, `${scope.companyId}\0${userId}`);
    } else {
      const suffix = `\0${userId}`;
      deleteMatchingKeys(store.responsibleUserMemberships, (key) => key.endsWith(suffix));
    }
  } else if (scope.principalType !== "agent") {
    clearBucket(store.activeUserMemberships);
    clearBucket(store.cloudTenantMemberships);
    if (scope.companyId) {
      const prefix = `${scope.companyId}\0`;
      deleteMatchingKeys(store.responsibleUserMemberships, (key) => key.startsWith(prefix));
    } else {
      clearBucket(store.responsibleUserMemberships);
    }
  }
}

export function invalidateMembershipReadCache(
  db: object,
  scope?: MembershipCacheInvalidationScope,
): void {
  if (!db || typeof db !== "object" || isDatabaseTransaction(db)) return;
  const store = stores.get(db);
  if (store) applyLocalMembershipInvalidation(store, scope);
  publishTableKindInvalidation("memberships", scope);
}

function applyLocalPermissionGrantInvalidation(
  store: MembershipReadCacheStore,
  scope?: MembershipCacheInvalidationScope,
): void {
  if (!scope || (!scope.companyId && !scope.principalId && !scope.userId)) {
    invalidateByTableKind(store, "grants");
    return;
  }

  const userId = scope.userId ?? (scope.principalType === "user" ? scope.principalId : undefined);

  if (scope.companyId && scope.principalType && scope.principalId) {
    const exactPrincipalKey = `${scope.companyId}\0${scope.principalType}\0${scope.principalId}`;
    const grantPrefix = `${exactPrincipalKey}\0`;
    deleteMatchingKeys(store.permissionGrants, (key) => key.startsWith(grantPrefix));
    deleteExactKey(store.principalGrants, exactPrincipalKey);
  } else if (scope.companyId && userId) {
    const exactPrincipalKey = `${scope.companyId}\0user\0${userId}`;
    const grantPrefix = `${exactPrincipalKey}\0`;
    deleteMatchingKeys(store.permissionGrants, (key) => key.startsWith(grantPrefix));
    deleteExactKey(store.principalGrants, exactPrincipalKey);
  } else if (scope.companyId) {
    const prefix = `${scope.companyId}\0`;
    deleteMatchingKeys(store.permissionGrants, (key) => key.startsWith(prefix));
    deleteMatchingKeys(store.principalGrants, (key) => key.startsWith(prefix));
  } else if (userId) {
    const marker = `\0user\0${userId}\0`;
    const suffix = `\0user\0${userId}`;
    deleteMatchingKeys(store.permissionGrants, (key) => key.includes(marker));
    deleteMatchingKeys(store.principalGrants, (key) => key.endsWith(suffix));
  } else {
    clearBucket(store.permissionGrants);
    clearBucket(store.principalGrants);
  }

  if (userId) {
    deleteExactKey(store.cloudTenantMemberships, userId);
  } else if (scope.principalType !== "agent") {
    clearBucket(store.cloudTenantMemberships);
  }
}

export function invalidatePermissionGrantReadCache(
  db: object,
  scope?: MembershipCacheInvalidationScope,
): void {
  if (!db || typeof db !== "object" || isDatabaseTransaction(db)) return;
  const store = stores.get(db);
  if (store) applyLocalPermissionGrantInvalidation(store, scope);
  publishTableKindInvalidation("grants", scope);
}

export function dropLocalMembershipAndGrantReadCache(db: object, scope: MembershipCacheInvalidationScope): void {
  if (!db || typeof db !== "object" || isDatabaseTransaction(db)) return;
  const store = stores.get(db);
  if (!store) return;
  applyLocalMembershipInvalidation(store, scope);
  applyLocalPermissionGrantInvalidation(store, scope);
}

function applyLocalInstanceAdminInvalidation(
  store: MembershipReadCacheStore,
  userId?: string,
): void {
  if (userId) {
    deleteExactKey(store.instanceAdmins, userId);
    deleteExactKey(store.cloudTenantMemberships, userId);
    return;
  }

  invalidateByTableKind(store, "instanceAdmins");
}

export function invalidateInstanceAdminReadCache(db: object, userId?: string): void {
  if (!db || typeof db !== "object" || isDatabaseTransaction(db)) return;
  const store = stores.get(db);
  if (store) applyLocalInstanceAdminInvalidation(store, userId);
  publishTableKindInvalidation("instanceAdmins", userId ? { userId } : undefined);
}

export function applyRemoteMembershipCacheInvalidation(
  event: CacheInvalidationEvent,
  targetDbs?: Iterable<object>,
): void {
  const scope: MembershipCacheInvalidationScope | undefined =
    event.companyId || event.principalType || event.principalId || event.userId
      ? {
          ...(event.companyId ? { companyId: event.companyId } : {}),
          ...(event.principalType ? { principalType: event.principalType } : {}),
          ...(event.principalId ? { principalId: event.principalId } : {}),
          ...(event.userId ? { userId: event.userId } : {}),
        }
      : undefined;

  const applyToStore = (store: MembershipReadCacheStore) => {
    if (event.scope === "company_memberships") {
      applyLocalMembershipInvalidation(store, scope);
    } else if (event.scope === "principal_permission_grants") {
      applyLocalPermissionGrantInvalidation(store, scope);
    } else if (event.scope === "instance_user_roles") {
      const userId =
        event.userId ?? (event.principalType === "user" ? event.principalId : undefined);
      applyLocalInstanceAdminInvalidation(store, userId);
    } else if (event.scope === "auth_users") {
      clearBucket(store.responsibleUserMemberships);
    }
  };

  if (targetDbs) {
    for (const db of targetDbs) {
      const store = stores.get(db);
      if (store) applyToStore(store);
    }
    return;
  }

  for (const ref of liveDbRefs) {
    const db = ref.deref();
    if (!db) {
      liveDbRefs.delete(ref);
      continue;
    }
    const store = stores.get(db);
    if (store) applyToStore(store);
  }
}

for (const scope of [
  "company_memberships",
  "principal_permission_grants",
  "instance_user_roles",
  "auth_users",
] as const) {
  cacheInvalidationBus.subscribe(scope, (event) => {
    applyRemoteMembershipCacheInvalidation(event);
  });
}

export function clearMembershipReadCacheForDb(db: Db | object): void {
  if (!db || typeof db !== "object") return;
  const store = stores.get(db);
  if (!store) return;
  clearBucket(store.activeMemberships);
  clearBucket(store.memberships);
  clearBucket(store.activeUserMemberships);
  clearBucket(store.cloudTenantMemberships);
  clearBucket(store.responsibleUserMemberships);
  clearBucket(store.permissionGrants);
  clearBucket(store.principalGrants);
  clearBucket(store.instanceAdmins);
}
