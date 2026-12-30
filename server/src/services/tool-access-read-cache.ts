import { types as utilTypes } from "node:util";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { toolApplications, toolConnections, toolProfileEntries, type Db } from "@paperclipai/db";
import {
  cacheInvalidationBus,
  installDrizzleTableSettlementHooks,
  publishCacheInvalidation,
} from "./cache-invalidation-bus.js";
import { preparedStatement, supportsPreparedStatements } from "./prepared-statements.js";
import { agentAccessConfiguredSql } from "./tool-access/connection-access-boundary.js";

const TOOL_ACCESS_READ_CACHE_TTL_MS = 15_000;
const MAX_TOOL_APPLICATION_BY_ID_ENTRIES = 2048;
const MAX_TOOL_APPLICATIONS_BY_COMPANY_ENTRIES = 512;
const MAX_TOOL_CONNECTION_POLICY_ENTRIES = 2048;
const MAX_TOOL_PROFILE_ENTRIES_BY_PROFILE = 2048;

const TOOL_APPLICATIONS_WATCHED_TABLES = new Set<unknown>([toolApplications]);
const TOOL_CONNECTIONS_WATCHED_TABLES = new Set<unknown>([toolConnections]);
const TOOL_PROFILE_ENTRIES_WATCHED_TABLES = new Set<unknown>([toolProfileEntries]);

const selectToolProfileEntriesByProfileIdsStatement = preparedStatement((db: Db) =>
  db
    .select()
    .from(toolProfileEntries)
    .where(and(
      eq(toolProfileEntries.companyId, sql.placeholder("companyId")),
      sql`${toolProfileEntries.profileId} = any(${sql.placeholder("profileIds")}::uuid[])`,
    ))
    .prepare("tool_access_cache_profile_entries_by_profile_ids"),
);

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
export type ToolProfileEntryRow = typeof toolProfileEntries.$inferSelect;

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

type CachedProfileEntriesEntry = {
  companyId: string;
  rows: ToolProfileEntryRow[];
  expiresAtMs: number;
  peerEpoch: number;
};

type InFlightEntry<T> = {
  promise: Promise<T>;
  version: number;
  peerEpoch: number;
};

type ToolAccessReadCacheState = {
  appVersion: number;
  connectionVersion: number;
  profileEntriesVersion: number;
  applicationsById: Map<string, CachedApplicationByIdEntry>;
  applicationsByIdInFlight: Map<string, InFlightEntry<ToolApplicationRow | null>>;
  applicationsByCompany: Map<string, CachedCompanyApplicationsEntry>;
  applicationsByCompanyInFlight: Map<string, InFlightEntry<ToolApplicationRow[]>>;
  connectionPoliciesById: Map<string, CachedConnectionPolicyEntry>;
  connectionPoliciesByIdInFlight: Map<string, InFlightEntry<ToolConnectionPolicySummary | null>>;
  profileEntriesByKey: Map<string, CachedProfileEntriesEntry>;
  profileEntriesByKeyInFlight: Map<string, InFlightEntry<ToolProfileEntryRow[]>>;
};

let globalToolApplicationsPeerEpoch = 0;
let globalToolConnectionsPeerEpoch = 0;
let globalToolProfileEntriesPeerEpoch = 0;

const toolAccessReadCaches = new WeakMap<object, ToolAccessReadCacheState>();
const hookedToolApplicationsDbs = new WeakSet<object>();
const hookedToolConnectionsDbs = new WeakSet<object>();
const hookedToolProfileEntriesDbs = new WeakSet<object>();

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
  (_event, meta) => {
    if (meta.source === "remote") {
      globalToolConnectionsPeerEpoch += 1;
    }
  },
  { includeLocal: false },
);

cacheInvalidationBus.subscribe(
  "tool_profile_entries",
  (_event, meta) => {
    if (meta.source === "remote") {
      globalToolProfileEntriesPeerEpoch += 1;
    }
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

function getFreshInFlight<T>(
  map: Map<string, InFlightEntry<T>>,
  key: string,
  expectedVersion: number,
  expectedPeerEpoch: number,
): Promise<T> | null {
  const existing = map.get(key);
  if (!existing) return null;
  if (existing.version !== expectedVersion || existing.peerEpoch !== expectedPeerEpoch) {
    map.delete(key);
    return null;
  }
  return existing.promise;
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

function invalidateProfileEntriesState(cache: ToolAccessReadCacheState, companyId?: string): void {
  cache.profileEntriesVersion += 1;
  cache.profileEntriesByKeyInFlight.clear();
  if (!companyId) {
    cache.profileEntriesByKey.clear();
    return;
  }
  for (const [key, entry] of cache.profileEntriesByKey) {
    if (entry.companyId === companyId) {
      cache.profileEntriesByKey.delete(key);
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
      profileEntriesVersion: 0,
      applicationsById: new Map(),
      applicationsByIdInFlight: new Map(),
      applicationsByCompany: new Map(),
      applicationsByCompanyInFlight: new Map(),
      connectionPoliciesById: new Map(),
      connectionPoliciesByIdInFlight: new Map(),
      profileEntriesByKey: new Map(),
      profileEntriesByKeyInFlight: new Map(),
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

    installDrizzleTableSettlementHooks(db, {
      watchedTables: TOOL_PROFILE_ENTRIES_WATCHED_TABLES,
      hookedDbs: hookedToolProfileEntriesDbs,
      onSettled: (hint) => {
        invalidateProfileEntriesState(cacheRef, hint.companyId);
        publishCacheInvalidation({
          scope: "tool_profile_entries",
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
  scope?: "tool_applications" | "tool_connections" | "tool_profile_entries",
  companyId?: string,
): void {
  if (!db) {
    if (!scope || scope === "tool_applications") globalToolApplicationsPeerEpoch += 1;
    if (!scope || scope === "tool_connections") globalToolConnectionsPeerEpoch += 1;
    if (!scope || scope === "tool_profile_entries") globalToolProfileEntriesPeerEpoch += 1;
    return;
  }
  if (typeof db !== "object") return;
  const cache = toolAccessReadCaches.get(db);
  if (!cache) return;
  if (!scope || scope === "tool_applications") invalidateApplicationsState(cache, companyId);
  if (!scope || scope === "tool_connections") invalidateConnectionsState(cache, companyId);
  if (!scope || scope === "tool_profile_entries") invalidateProfileEntriesState(cache, companyId);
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

  const readVersion = cache.appVersion;
  const readPeerEpoch = globalToolApplicationsPeerEpoch;
  const existing = getFreshInFlight(
    cache.applicationsByIdInFlight,
    applicationId,
    readVersion,
    readPeerEpoch,
  );
  if (existing) {
    const resolved = await existing;
    return resolved ? cloneApplicationRow(resolved) : null;
  }

  let flightEntry: InFlightEntry<ToolApplicationRow | null>;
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
      if (cache.applicationsByIdInFlight.get(applicationId) === flightEntry) {
        cache.applicationsByIdInFlight.delete(applicationId);
      }
    });

  flightEntry = { promise: pending, version: readVersion, peerEpoch: readPeerEpoch };
  cache.applicationsByIdInFlight.set(applicationId, flightEntry);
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
  const readVersion = cache.appVersion;
  const readPeerEpoch = globalToolApplicationsPeerEpoch;
  const joinedInFlight: Array<readonly [string, Promise<ToolApplicationRow | null>]> = [];
  const missingIds: string[] = [];

  for (const id of uniqueIds) {
    const hit = getFreshApplicationById(cache, id, nowMs);
    if (hit.hit) {
      if (hit.row) result.set(id, hit.row);
      continue;
    }
    const existing = getFreshInFlight(
      cache.applicationsByIdInFlight,
      id,
      readVersion,
      readPeerEpoch,
    );
    if (existing) {
      joinedInFlight.push([id, existing]);
    } else {
      missingIds.push(id);
    }
  }

  let batchPromise: Promise<Map<string, ToolApplicationRow>> | null = null;
  if (missingIds.length > 0) {
    batchPromise = db
      .select()
      .from(toolApplications)
      .where(inArray(toolApplications.id, missingIds))
      .then((rows) => {
        const fetchedById = new Map(rows.map((row) => [row.id, row]));
        if (cache.appVersion === readVersion && globalToolApplicationsPeerEpoch === readPeerEpoch) {
          const expiresAtMs = Date.now() + TOOL_ACCESS_READ_CACHE_TTL_MS;
          for (const id of missingIds) {
            const row = fetchedById.get(id) ?? null;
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
        return fetchedById;
      });

    for (const id of missingIds) {
      let flightEntry: InFlightEntry<ToolApplicationRow | null>;
      const perIdPromise = batchPromise
        .then((fetchedById) => fetchedById.get(id) ?? null)
        .finally(() => {
          if (cache.applicationsByIdInFlight.get(id) === flightEntry) {
            cache.applicationsByIdInFlight.delete(id);
          }
        });
      // Prevent unhandled rejection if a sibling caller doesn't await this derived promise.
      void perIdPromise.catch(() => {});
      flightEntry = { promise: perIdPromise, version: readVersion, peerEpoch: readPeerEpoch };
      cache.applicationsByIdInFlight.set(id, flightEntry);
    }
  }

  const [joinedRows, fetchedById] = await Promise.all([
    joinedInFlight.length > 0
      ? Promise.all(joinedInFlight.map(async ([id, promise]) => [id, await promise] as const))
      : Promise.resolve([] as Array<readonly [string, ToolApplicationRow | null]>),
    batchPromise ?? Promise.resolve(null),
  ]);

  for (const [id, row] of joinedRows) {
    if (row) result.set(id, cloneApplicationRow(row));
  }
  if (fetchedById) {
    for (const [id, row] of fetchedById) {
      result.set(id, cloneApplicationRow(row));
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

  const readVersion = cache.appVersion;
  const readPeerEpoch = globalToolApplicationsPeerEpoch;
  const existing = getFreshInFlight(
    cache.applicationsByCompanyInFlight,
    companyId,
    readVersion,
    readPeerEpoch,
  );
  if (existing) {
    return (await existing).map(cloneApplicationRow);
  }

  let flightEntry: InFlightEntry<ToolApplicationRow[]>;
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
      if (cache.applicationsByCompanyInFlight.get(companyId) === flightEntry) {
        cache.applicationsByCompanyInFlight.delete(companyId);
      }
    });

  flightEntry = { promise: pending, version: readVersion, peerEpoch: readPeerEpoch };
  cache.applicationsByCompanyInFlight.set(companyId, flightEntry);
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

  const readVersion = cache.connectionVersion;
  const readPeerEpoch = globalToolConnectionsPeerEpoch;
  const existing = getFreshInFlight(
    cache.connectionPoliciesByIdInFlight,
    connectionId,
    readVersion,
    readPeerEpoch,
  );
  if (existing) {
    const resolved = await existing;
    return resolved ? cloneConnectionPolicySummary(resolved) : null;
  }

  let flightEntry: InFlightEntry<ToolConnectionPolicySummary | null>;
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
      if (cache.connectionPoliciesByIdInFlight.get(connectionId) === flightEntry) {
        cache.connectionPoliciesByIdInFlight.delete(connectionId);
      }
    });

  flightEntry = { promise: pending, version: readVersion, peerEpoch: readPeerEpoch };
  cache.connectionPoliciesByIdInFlight.set(connectionId, flightEntry);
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
  const readVersion = cache.connectionVersion;
  const readPeerEpoch = globalToolConnectionsPeerEpoch;
  const joinedInFlight: Array<readonly [string, Promise<ToolConnectionPolicySummary | null>]> = [];
  const missingIds: string[] = [];

  for (const id of uniqueIds) {
    const hit = getFreshConnectionPolicyById(cache, id, nowMs);
    if (hit.hit) {
      if (hit.row) result.set(id, hit.row);
      continue;
    }
    const existing = getFreshInFlight(
      cache.connectionPoliciesByIdInFlight,
      id,
      readVersion,
      readPeerEpoch,
    );
    if (existing) {
      joinedInFlight.push([id, existing]);
    } else {
      missingIds.push(id);
    }
  }

  let batchPromise: Promise<Map<string, ToolConnectionPolicySummary>> | null = null;
  if (missingIds.length > 0) {
    batchPromise = db
      .select(connectionPolicySelectColumns)
      .from(toolConnections)
      .where(inArray(toolConnections.id, missingIds))
      .then((rows) => {
        const fetchedById = new Map(rows.map((row) => [row.id, row]));
        if (cache.connectionVersion === readVersion && globalToolConnectionsPeerEpoch === readPeerEpoch) {
          const expiresAtMs = Date.now() + TOOL_ACCESS_READ_CACHE_TTL_MS;
          for (const id of missingIds) {
            const row = fetchedById.get(id) ?? null;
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
        return fetchedById;
      });

    for (const id of missingIds) {
      let flightEntry: InFlightEntry<ToolConnectionPolicySummary | null>;
      const perIdPromise = batchPromise
        .then((fetchedById) => fetchedById.get(id) ?? null)
        .finally(() => {
          if (cache.connectionPoliciesByIdInFlight.get(id) === flightEntry) {
            cache.connectionPoliciesByIdInFlight.delete(id);
          }
        });
      void perIdPromise.catch(() => {});
      flightEntry = { promise: perIdPromise, version: readVersion, peerEpoch: readPeerEpoch };
      cache.connectionPoliciesByIdInFlight.set(id, flightEntry);
    }
  }

  const [joinedRows, fetchedById] = await Promise.all([
    joinedInFlight.length > 0
      ? Promise.all(joinedInFlight.map(async ([id, promise]) => [id, await promise] as const))
      : Promise.resolve([] as Array<readonly [string, ToolConnectionPolicySummary | null]>),
    batchPromise ?? Promise.resolve(null),
  ]);

  for (const [id, row] of joinedRows) {
    if (row) result.set(id, cloneConnectionPolicySummary(row));
  }
  if (fetchedById) {
    for (const [id, row] of fetchedById) {
      result.set(id, cloneConnectionPolicySummary(row));
    }
  }
  return result;
}

function getFreshProfileEntriesByKey(
  cache: ToolAccessReadCacheState,
  key: string,
  nowMs: number,
): { hit: true; rows: ToolProfileEntryRow[] } | { hit: false } {
  const entry = cache.profileEntriesByKey.get(key);
  if (!entry) return { hit: false };
  if (entry.peerEpoch !== globalToolProfileEntriesPeerEpoch || entry.expiresAtMs <= nowMs) {
    cache.profileEntriesByKey.delete(key);
    return { hit: false };
  }
  cache.profileEntriesByKey.delete(key);
  cache.profileEntriesByKey.set(key, entry);
  return { hit: true, rows: entry.rows };
}

export async function readCachedToolProfileEntriesByProfileIds(
  db: Pick<Db, "select">,
  companyId: string,
  profileIds: readonly string[],
): Promise<ToolProfileEntryRow[]> {
  const uniqueIds = [...new Set(profileIds.filter(Boolean))];
  if (uniqueIds.length === 0) return [];

  const cache = getToolAccessReadCache(db);
  if (!cache) {
    return supportsPreparedStatements(db)
      ? selectToolProfileEntriesByProfileIdsStatement(db as Db).execute({ companyId, profileIds: uniqueIds })
      : db
        .select()
        .from(toolProfileEntries)
        .where(and(
          eq(toolProfileEntries.companyId, companyId),
          inArray(toolProfileEntries.profileId, uniqueIds),
        ));
  }

  const nowMs = Date.now();
  const readVersion = cache.profileEntriesVersion;
  const readPeerEpoch = globalToolProfileEntriesPeerEpoch;
  const cachedByProfile = new Map<string, ToolProfileEntryRow[]>();
  const joinedInFlight: Array<readonly [string, Promise<ToolProfileEntryRow[]>]> = [];
  const missingIds: string[] = [];

  for (const profileId of uniqueIds) {
    const key = `${companyId}:${profileId}`;
    const hit = getFreshProfileEntriesByKey(cache, key, nowMs);
    if (hit.hit) {
      cachedByProfile.set(profileId, hit.rows);
      continue;
    }
    const existing = getFreshInFlight(
      cache.profileEntriesByKeyInFlight,
      key,
      readVersion,
      readPeerEpoch,
    );
    if (existing) {
      joinedInFlight.push([profileId, existing]);
    } else {
      missingIds.push(profileId);
    }
  }

  let batchPromise: Promise<Map<string, ToolProfileEntryRow[]>> | null = null;
  if (missingIds.length > 0) {
    batchPromise = selectToolProfileEntriesByProfileIdsStatement(db as Db)
      .execute({ companyId, profileIds: missingIds })
      .then((rows) => {
        const fetchedByProfile = new Map<string, ToolProfileEntryRow[]>(missingIds.map((id) => [id, []]));
        for (const row of rows) {
          let list = fetchedByProfile.get(row.profileId);
          if (!list) {
            list = [];
            fetchedByProfile.set(row.profileId, list);
          }
          list.push(row);
        }
        if (cache.profileEntriesVersion === readVersion && globalToolProfileEntriesPeerEpoch === readPeerEpoch) {
          const expiresAtMs = Date.now() + TOOL_ACCESS_READ_CACHE_TTL_MS;
          for (const profileId of missingIds) {
            const profileRows = fetchedByProfile.get(profileId) ?? [];
            setBoundedLruEntry(
              cache.profileEntriesByKey,
              `${companyId}:${profileId}`,
              {
                companyId,
                rows: profileRows,
                expiresAtMs,
                peerEpoch: readPeerEpoch,
              },
              MAX_TOOL_PROFILE_ENTRIES_BY_PROFILE,
            );
          }
        }
        return fetchedByProfile;
      });

    for (const profileId of missingIds) {
      const key = `${companyId}:${profileId}`;
      let flightEntry: InFlightEntry<ToolProfileEntryRow[]>;
      const perProfilePromise = batchPromise
        .then((fetchedByProfile) => fetchedByProfile.get(profileId) ?? [])
        .finally(() => {
          if (cache.profileEntriesByKeyInFlight.get(key) === flightEntry) {
            cache.profileEntriesByKeyInFlight.delete(key);
          }
        });
      void perProfilePromise.catch(() => {});
      flightEntry = { promise: perProfilePromise, version: readVersion, peerEpoch: readPeerEpoch };
      cache.profileEntriesByKeyInFlight.set(key, flightEntry);
    }
  }

  const [joinedRows, fetchedByProfile] = await Promise.all([
    joinedInFlight.length > 0
      ? Promise.all(joinedInFlight.map(async ([profileId, promise]) => [profileId, await promise] as const))
      : Promise.resolve([] as Array<readonly [string, ToolProfileEntryRow[]]>),
    batchPromise ?? Promise.resolve(null),
  ]);

  for (const [profileId, rows] of joinedRows) {
    cachedByProfile.set(profileId, rows);
  }
  if (fetchedByProfile) {
    for (const [profileId, rows] of fetchedByProfile) {
      cachedByProfile.set(profileId, rows);
    }
  }

  const result: ToolProfileEntryRow[] = [];
  for (const profileId of uniqueIds) {
    const rows = cachedByProfile.get(profileId);
    if (rows) {
      for (let i = 0; i < rows.length; i += 1) {
        result.push(rows[i]!);
      }
    }
  }
  return result;
}
