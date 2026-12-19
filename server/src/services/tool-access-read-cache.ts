import { types as utilTypes } from "node:util";
import { desc, eq, inArray } from "drizzle-orm";
import { toolApplications, toolConnections, type Db } from "@paperclipai/db";
import {
  cacheInvalidationBus,
  installDrizzleTableSettlementHooks,
  publishCacheInvalidation,
} from "./cache-invalidation-bus.js";
import { agentAccessConfiguredSql } from "./tool-access/connection-access-boundary.js";

const TOOL_ACCESS_READ_CACHE_TTL_MS = 15_000;
const MAX_TOOL_APPLICATION_BY_ID_ENTRIES = 2048;
const MAX_TOOL_APPLICATIONS_BY_COMPANY_ENTRIES = 512;
const MAX_TOOL_CONNECTION_POLICY_ENTRIES = 2048;

const TOOL_APPLICATIONS_WATCHED_TABLES = new Set<unknown>([toolApplications]);
const TOOL_CONNECTIONS_WATCHED_TABLES = new Set<unknown>([toolConnections]);

/**
 * Health-check updates on `tool_connections` only touch health/timestamp columns
 * and never alter companyId, applicationId, enabled, status, transport, or
 * config.agentAccess — so they do not invalidate policy-summary reads.
 */
const TOOL_CONNECTION_POLICY_IGNORED_UPDATE_COLUMNS = new Set<string>([
  "healthStatus",
  "healthCheckedAt",
  "healthMessage",
  "updatedAt",
]);

export type ToolApplicationRow = typeof toolApplications.$inferSelect;

export type ToolConnectionPolicySummary = {
  id: string;
  companyId: string;
  applicationId: string;
  enabled: boolean;
  status: string;
  transport: string;
  agentAccessConfigured: boolean;
};

type CachedApplicationByIdEntry = {
  companyId: string | null;
  row: ToolApplicationRow | null;
  expiresAtMs: number;
  peerEpoch: number;
};

type CachedCompanyApplicationsEntry = {
  rows: ToolApplicationRow[];
  expiresAtMs: number;
  peerEpoch: number;
};

type CachedConnectionPolicyEntry = {
  companyId: string | null;
  row: ToolConnectionPolicySummary | null;
  expiresAtMs: number;
  peerEpoch: number;
};

type ToolAccessReadCacheState = {
  appVersion: number;
  connectionVersion: number;
  applicationsById: Map<string, CachedApplicationByIdEntry>;
  applicationsByIdInFlight: Map<string, Promise<ToolApplicationRow | null>>;
  applicationsByCompany: Map<string, CachedCompanyApplicationsEntry>;
  applicationsByCompanyInFlight: Map<string, Promise<ToolApplicationRow[]>>;
  connectionPoliciesById: Map<string, CachedConnectionPolicyEntry>;
  connectionPoliciesByIdInFlight: Map<string, Promise<ToolConnectionPolicySummary | null>>;
};

let globalToolApplicationsPeerEpoch = 0;
let globalToolConnectionsPeerEpoch = 0;

const toolAccessReadCaches = new WeakMap<object, ToolAccessReadCacheState>();
const hookedToolApplicationsDbs = new WeakSet<object>();
const hookedToolConnectionsDbs = new WeakSet<object>();

cacheInvalidationBus.subscribe(
  "tool_applications",
  (_event, meta) => {
    if (meta.source === "remote") {
      globalToolApplicationsPeerEpoch += 1;
    }
  },
  { includeLocal: false },
);

cacheInvalidationBus.subscribe(
  "tool_connections",
  () => {
    globalToolConnectionsPeerEpoch += 1;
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

function cloneApplicationRow(row: ToolApplicationRow): ToolApplicationRow {
  return { ...row };
}

function cloneConnectionPolicySummary(row: ToolConnectionPolicySummary): ToolConnectionPolicySummary {
  return { ...row };
}

function shouldIgnoreToolConnectionPolicyMutation(input: {
  method: "insert" | "update" | "delete";
  table: unknown;
  payload?: unknown;
}): boolean {
  if (input.method !== "update" || !input.payload || typeof input.payload !== "object" || Array.isArray(input.payload)) {
    return false;
  }
  const keys = Object.keys(input.payload as Record<string, unknown>);
  return keys.length > 0 && keys.every((key) => TOOL_CONNECTION_POLICY_IGNORED_UPDATE_COLUMNS.has(key));
}

function invalidateApplicationsState(cache: ToolAccessReadCacheState, companyId?: string): void {
  cache.appVersion += 1;
  cache.applicationsByIdInFlight.clear();
  if (!companyId) {
    cache.applicationsById.clear();
    cache.applicationsByCompany.clear();
    cache.applicationsByCompanyInFlight.clear();
    return;
  }
  cache.applicationsByCompany.delete(companyId);
  cache.applicationsByCompanyInFlight.delete(companyId);
  for (const [key, entry] of cache.applicationsById) {
    if (entry.companyId === null || entry.companyId === companyId) {
      cache.applicationsById.delete(key);
    }
  }
}

function invalidateConnectionsState(cache: ToolAccessReadCacheState, companyId?: string): void {
  cache.connectionVersion += 1;
  cache.connectionPoliciesByIdInFlight.clear();
  if (!companyId) {
    cache.connectionPoliciesById.clear();
    return;
  }
  for (const [key, entry] of cache.connectionPoliciesById) {
    if (entry.companyId === null || entry.companyId === companyId) {
      cache.connectionPoliciesById.delete(key);
    }
  }
}

function getToolAccessReadCache(db: unknown): ToolAccessReadCacheState | null {
  if (!isCacheableDrizzleDbHandle(db)) return null;
  let cache = toolAccessReadCaches.get(db);
  if (!cache) {
    cache = {
      appVersion: 0,
      connectionVersion: 0,
      applicationsById: new Map(),
      applicationsByIdInFlight: new Map(),
      applicationsByCompany: new Map(),
      applicationsByCompanyInFlight: new Map(),
      connectionPoliciesById: new Map(),
      connectionPoliciesByIdInFlight: new Map(),
    };
    toolAccessReadCaches.set(db, cache);
    const cacheRef = cache;

    installDrizzleTableSettlementHooks(db, {
      watchedTables: TOOL_APPLICATIONS_WATCHED_TABLES,
      hookedDbs: hookedToolApplicationsDbs,
      onSettled: (hint) => {
        invalidateApplicationsState(cacheRef, hint.companyId);
        publishCacheInvalidation({
          scope: "tool_applications",
          ...(hint.companyId ? { companyId: hint.companyId } : {}),
          ...(hint.reason ? { reason: hint.reason } : {}),
        });
      },
    });

    installDrizzleTableSettlementHooks(db, {
      watchedTables: TOOL_CONNECTIONS_WATCHED_TABLES,
      hookedDbs: hookedToolConnectionsDbs,
      shouldIgnoreMutation: shouldIgnoreToolConnectionPolicyMutation,
      onSettled: (hint) => {
        invalidateConnectionsState(cacheRef, hint.companyId);
        publishCacheInvalidation({
          scope: "tool_connections",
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
export function ensureToolAccessReadCacheHooks(db: unknown): void {
  getToolAccessReadCache(db);
}

export function invalidateToolAccessReadCache(
  db?: unknown,
  scope?: "tool_applications" | "tool_connections",
  companyId?: string,
): void {
  if (!db) {
    if (!scope || scope === "tool_applications") globalToolApplicationsPeerEpoch += 1;
    if (!scope || scope === "tool_connections") globalToolConnectionsPeerEpoch += 1;
    return;
  }
  if (typeof db !== "object") return;
  const cache = toolAccessReadCaches.get(db);
  if (!cache) return;
  if (!scope || scope === "tool_applications") invalidateApplicationsState(cache, companyId);
  if (!scope || scope === "tool_connections") invalidateConnectionsState(cache, companyId);
}

function getFreshApplicationById(
  cache: ToolAccessReadCacheState,
  applicationId: string,
  nowMs: number,
): { hit: true; row: ToolApplicationRow | null } | { hit: false } {
  const entry = cache.applicationsById.get(applicationId);
  if (!entry) return { hit: false };
  if (entry.peerEpoch !== globalToolApplicationsPeerEpoch || entry.expiresAtMs <= nowMs) {
    cache.applicationsById.delete(applicationId);
    return { hit: false };
  }
  // Touch LRU recency.
  cache.applicationsById.delete(applicationId);
  cache.applicationsById.set(applicationId, entry);
  return { hit: true, row: entry.row ? cloneApplicationRow(entry.row) : null };
}

function getFreshConnectionPolicyById(
  cache: ToolAccessReadCacheState,
  connectionId: string,
  nowMs: number,
): { hit: true; row: ToolConnectionPolicySummary | null } | { hit: false } {
  const entry = cache.connectionPoliciesById.get(connectionId);
  if (!entry) return { hit: false };
  if (entry.peerEpoch !== globalToolConnectionsPeerEpoch || entry.expiresAtMs <= nowMs) {
    cache.connectionPoliciesById.delete(connectionId);
    return { hit: false };
  }
  cache.connectionPoliciesById.delete(connectionId);
  cache.connectionPoliciesById.set(connectionId, entry);
  return { hit: true, row: entry.row ? cloneConnectionPolicySummary(entry.row) : null };
}

export async function readCachedToolApplicationById(
  db: Pick<Db, "select">,
  applicationId: string,
): Promise<ToolApplicationRow | null> {
  const cache = getToolAccessReadCache(db);
  if (!cache) {
    const [row] = await db
      .select()
      .from(toolApplications)
      .where(eq(toolApplications.id, applicationId));
    return row ?? null;
  }

  const nowMs = Date.now();
  const hit = getFreshApplicationById(cache, applicationId, nowMs);
  if (hit.hit) return hit.row;

  const existing = cache.applicationsByIdInFlight.get(applicationId);
  if (existing) {
    const resolved = await existing;
    return resolved ? cloneApplicationRow(resolved) : null;
  }

  const readVersion = cache.appVersion;
  const readPeerEpoch = globalToolApplicationsPeerEpoch;
  const pending = db
    .select()
    .from(toolApplications)
    .where(eq(toolApplications.id, applicationId))
    .then((rows) => {
      const row = rows[0] ?? null;
      if (cache.appVersion === readVersion && globalToolApplicationsPeerEpoch === readPeerEpoch) {
        setBoundedLruEntry(
          cache.applicationsById,
          applicationId,
          {
            companyId: row?.companyId ?? null,
            row: row ? cloneApplicationRow(row) : null,
            expiresAtMs: Date.now() + TOOL_ACCESS_READ_CACHE_TTL_MS,
            peerEpoch: readPeerEpoch,
          },
          MAX_TOOL_APPLICATION_BY_ID_ENTRIES,
        );
      }
      return row;
    })
    .finally(() => {
      if (cache.applicationsByIdInFlight.get(applicationId) === pending) {
        cache.applicationsByIdInFlight.delete(applicationId);
      }
    });

  cache.applicationsByIdInFlight.set(applicationId, pending);
  const row = await pending;
  return row ? cloneApplicationRow(row) : null;
}

export async function readCachedToolApplicationsByIds(
  db: Pick<Db, "select">,
  applicationIds: readonly string[],
): Promise<Map<string, ToolApplicationRow>> {
  const uniqueIds = [...new Set(applicationIds.filter(Boolean))];
  const result = new Map<string, ToolApplicationRow>();
  if (uniqueIds.length === 0) return result;

  const cache = getToolAccessReadCache(db);
  if (!cache) {
    const rows = await db
      .select()
      .from(toolApplications)
      .where(inArray(toolApplications.id, uniqueIds));
    for (const row of rows) result.set(row.id, row);
    return result;
  }

  const nowMs = Date.now();
  const missingIds: string[] = [];
  for (const id of uniqueIds) {
    const hit = getFreshApplicationById(cache, id, nowMs);
    if (hit.hit) {
      if (hit.row) result.set(id, hit.row);
    } else {
      missingIds.push(id);
    }
  }
  if (missingIds.length === 0) return result;

  const readVersion = cache.appVersion;
  const readPeerEpoch = globalToolApplicationsPeerEpoch;
  const rows = await db
    .select()
    .from(toolApplications)
    .where(inArray(toolApplications.id, missingIds));
  const fetchedById = new Map(rows.map((row) => [row.id, row]));
  const expiresAtMs = Date.now() + TOOL_ACCESS_READ_CACHE_TTL_MS;
  const canStore =
    cache.appVersion === readVersion && globalToolApplicationsPeerEpoch === readPeerEpoch;

  for (const id of missingIds) {
    const row = fetchedById.get(id) ?? null;
    if (row) result.set(id, cloneApplicationRow(row));
    if (canStore) {
      setBoundedLruEntry(
        cache.applicationsById,
        id,
        {
          companyId: row?.companyId ?? null,
          row: row ? cloneApplicationRow(row) : null,
          expiresAtMs,
          peerEpoch: readPeerEpoch,
        },
        MAX_TOOL_APPLICATION_BY_ID_ENTRIES,
      );
    }
  }
  return result;
}

export async function readCachedCompanyToolApplications(
  db: Pick<Db, "select">,
  companyId: string,
): Promise<ToolApplicationRow[]> {
  const cache = getToolAccessReadCache(db);
  if (!cache) {
    return db
      .select()
      .from(toolApplications)
      .where(eq(toolApplications.companyId, companyId))
      .orderBy(desc(toolApplications.updatedAt));
  }

  const nowMs = Date.now();
  const entry = cache.applicationsByCompany.get(companyId);
  if (entry) {
    if (entry.peerEpoch === globalToolApplicationsPeerEpoch && entry.expiresAtMs > nowMs) {
      cache.applicationsByCompany.delete(companyId);
      cache.applicationsByCompany.set(companyId, entry);
      return entry.rows.map(cloneApplicationRow);
    }
    cache.applicationsByCompany.delete(companyId);
  }

  const existing = cache.applicationsByCompanyInFlight.get(companyId);
  if (existing) {
    return (await existing).map(cloneApplicationRow);
  }

  const readVersion = cache.appVersion;
  const readPeerEpoch = globalToolApplicationsPeerEpoch;
  const pending = db
    .select()
    .from(toolApplications)
    .where(eq(toolApplications.companyId, companyId))
    .orderBy(desc(toolApplications.updatedAt))
    .then((rows) => {
      if (cache.appVersion === readVersion && globalToolApplicationsPeerEpoch === readPeerEpoch) {
        const expiresAtMs = Date.now() + TOOL_ACCESS_READ_CACHE_TTL_MS;
        const cloned = rows.map(cloneApplicationRow);
        setBoundedLruEntry(
          cache.applicationsByCompany,
          companyId,
          { rows: cloned, expiresAtMs, peerEpoch: readPeerEpoch },
          MAX_TOOL_APPLICATIONS_BY_COMPANY_ENTRIES,
        );
        for (const row of cloned) {
          setBoundedLruEntry(
            cache.applicationsById,
            row.id,
            {
              companyId: row.companyId,
              row: cloneApplicationRow(row),
              expiresAtMs,
              peerEpoch: readPeerEpoch,
            },
            MAX_TOOL_APPLICATION_BY_ID_ENTRIES,
          );
        }
      }
      return rows;
    })
    .finally(() => {
      if (cache.applicationsByCompanyInFlight.get(companyId) === pending) {
        cache.applicationsByCompanyInFlight.delete(companyId);
      }
    });

  cache.applicationsByCompanyInFlight.set(companyId, pending);
  return (await pending).map(cloneApplicationRow);
}

const connectionPolicySelectColumns = {
  id: toolConnections.id,
  companyId: toolConnections.companyId,
  applicationId: toolConnections.applicationId,
  enabled: toolConnections.enabled,
  status: toolConnections.status,
  transport: toolConnections.transport,
  agentAccessConfigured: agentAccessConfiguredSql(),
};

export async function readCachedToolConnectionPolicyById(
  db: Pick<Db, "select">,
  connectionId: string,
): Promise<ToolConnectionPolicySummary | null> {
  const cache = getToolAccessReadCache(db);
  if (!cache) {
    const [row] = await db
      .select(connectionPolicySelectColumns)
      .from(toolConnections)
      .where(eq(toolConnections.id, connectionId));
    return row ?? null;
  }

  const nowMs = Date.now();
  const hit = getFreshConnectionPolicyById(cache, connectionId, nowMs);
  if (hit.hit) return hit.row;

  const existing = cache.connectionPoliciesByIdInFlight.get(connectionId);
  if (existing) {
    const resolved = await existing;
    return resolved ? cloneConnectionPolicySummary(resolved) : null;
  }

  const readVersion = cache.connectionVersion;
  const readPeerEpoch = globalToolConnectionsPeerEpoch;
  const pending = db
    .select(connectionPolicySelectColumns)
    .from(toolConnections)
    .where(eq(toolConnections.id, connectionId))
    .then((rows) => {
      const row = rows[0] ?? null;
      if (cache.connectionVersion === readVersion && globalToolConnectionsPeerEpoch === readPeerEpoch) {
        setBoundedLruEntry(
          cache.connectionPoliciesById,
          connectionId,
          {
            companyId: row?.companyId ?? null,
            row: row ? cloneConnectionPolicySummary(row) : null,
            expiresAtMs: Date.now() + TOOL_ACCESS_READ_CACHE_TTL_MS,
            peerEpoch: readPeerEpoch,
          },
          MAX_TOOL_CONNECTION_POLICY_ENTRIES,
        );
      }
      return row;
    })
    .finally(() => {
      if (cache.connectionPoliciesByIdInFlight.get(connectionId) === pending) {
        cache.connectionPoliciesByIdInFlight.delete(connectionId);
      }
    });

  cache.connectionPoliciesByIdInFlight.set(connectionId, pending);
  const row = await pending;
  return row ? cloneConnectionPolicySummary(row) : null;
}

export async function readCachedToolConnectionPoliciesByIds(
  db: Pick<Db, "select">,
  connectionIds: readonly string[],
): Promise<Map<string, ToolConnectionPolicySummary>> {
  const uniqueIds = [...new Set(connectionIds.filter(Boolean))];
  const result = new Map<string, ToolConnectionPolicySummary>();
  if (uniqueIds.length === 0) return result;

  const cache = getToolAccessReadCache(db);
  if (!cache) {
    const rows = await db
      .select(connectionPolicySelectColumns)
      .from(toolConnections)
      .where(inArray(toolConnections.id, uniqueIds));
    for (const row of rows) result.set(row.id, row);
    return result;
  }

  const nowMs = Date.now();
  const missingIds: string[] = [];
  for (const id of uniqueIds) {
    const hit = getFreshConnectionPolicyById(cache, id, nowMs);
    if (hit.hit) {
      if (hit.row) result.set(id, hit.row);
    } else {
      missingIds.push(id);
    }
  }
  if (missingIds.length === 0) return result;

  const readVersion = cache.connectionVersion;
  const readPeerEpoch = globalToolConnectionsPeerEpoch;
  const rows = await db
    .select(connectionPolicySelectColumns)
    .from(toolConnections)
    .where(inArray(toolConnections.id, missingIds));
  const fetchedById = new Map(rows.map((row) => [row.id, row]));
  const expiresAtMs = Date.now() + TOOL_ACCESS_READ_CACHE_TTL_MS;
  const canStore =
    cache.connectionVersion === readVersion && globalToolConnectionsPeerEpoch === readPeerEpoch;

  for (const id of missingIds) {
    const row = fetchedById.get(id) ?? null;
    if (row) result.set(id, cloneConnectionPolicySummary(row));
    if (canStore) {
      setBoundedLruEntry(
        cache.connectionPoliciesById,
        id,
        {
          companyId: row?.companyId ?? null,
          row: row ? cloneConnectionPolicySummary(row) : null,
          expiresAtMs,
          peerEpoch: readPeerEpoch,
        },
        MAX_TOOL_CONNECTION_POLICY_ENTRIES,
      );
    }
  }
  return result;
}
