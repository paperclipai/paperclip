import { and, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { toolApplications, toolCatalogEntries, toolConnections } from "@paperclipai/db";
import { readMcpIcons, type McpIcon, type ProviderToolIconEntry } from "@paperclipai/shared";
import { connectionToolNamespace, slugSegment } from "../../tool-gateway.js";
import { assignedToolName } from "../../native-runtime/assigned-mcp-tools.js";

/** Most icon entries returned per company. The chat only needs the tools that declare icons. */
const MAX_ICON_ENTRIES = 500;
/** Short TTL for sanitized provider icon payloads, keyed per (db, companyId, sortedVisibleConnectionIds). */
const ICON_CACHE_TTL_MS = 60_000;
const MAX_ICON_CACHE_ENTRIES = 256;
/** Bounded memory budget for cached icon lists per db instance (4 MiB total, 1 MiB per single list). */
const MAX_ICON_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_ICON_CACHE_ENTRY_BYTES = 1 * 1024 * 1024;

type CachedIconList = {
  expiresAt: number;
  bytes: number;
  entries: ProviderToolIconEntry[];
};

type DbIconCache = {
  entries: Map<string, CachedIconList>;
  inFlight: Map<string, Promise<ProviderToolIconEntry[]>>;
  generation: number;
  totalBytes: number;
};

export interface ProviderToolIconsCacheLimits {
  ttlMs?: number;
  maxEntries?: number;
  maxBytes?: number;
  maxEntryBytes?: number;
}

export function createProviderToolIconsCache(limits: ProviderToolIconsCacheLimits = {}) {
  const ttlMs = limits.ttlMs ?? ICON_CACHE_TTL_MS;
  const maxEntries = limits.maxEntries ?? MAX_ICON_CACHE_ENTRIES;
  const maxBytes = limits.maxBytes ?? MAX_ICON_CACHE_BYTES;
  const maxEntryBytes = limits.maxEntryBytes ?? MAX_ICON_CACHE_ENTRY_BYTES;
  const state: DbIconCache = { entries: new Map(), inFlight: new Map(), generation: 0, totalBytes: 0 };

  const setEntry = (key: string, entries: ProviderToolIconEntry[], now = Date.now()): boolean => {
    pruneExpiredCacheEntries(state, now);
    const entryBytes = estimateIconEntriesBytes(entries);
    if (entryBytes > maxEntryBytes) return false;
    deleteCacheKey(state, key);
    while (
      state.entries.size >= maxEntries
      || (state.entries.size > 0 && state.totalBytes + entryBytes > maxBytes)
    ) {
      const oldestKey = state.entries.keys().next().value;
      if (oldestKey === undefined) break;
      deleteCacheKey(state, oldestKey);
    }
    state.entries.set(key, { expiresAt: now + ttlMs, bytes: entryBytes, entries });
    state.totalBytes += entryBytes;
    return true;
  };

  return {
    get(key: string, now = Date.now()): ProviderToolIconEntry[] | undefined {
      const cached = state.entries.get(key);
      if (!cached) return undefined;
      if (cached.expiresAt > now) {
        // Refresh insertion order for LRU eviction.
        state.entries.delete(key);
        state.entries.set(key, cached);
        return cached.entries;
      }
      deleteCacheKey(state, key);
      return undefined;
    },
    getInFlight(key: string): Promise<ProviderToolIconEntry[]> | undefined {
      return state.inFlight.get(key);
    },
    trackInFlight(key: string, load: () => Promise<ProviderToolIconEntry[]>): Promise<ProviderToolIconEntry[]> {
      const generation = state.generation;
      const promise = load()
        .then((entries) => {
          if (state.generation === generation) {
            setEntry(key, entries);
          }
          return entries;
        })
        .finally(() => {
          if (state.inFlight.get(key) === promise) {
            state.inFlight.delete(key);
          }
        });
      state.inFlight.set(key, promise);
      return promise;
    },
    set: setEntry,
    clear(companyPrefix?: string): void {
      state.generation += 1;
      if (!companyPrefix) {
        state.entries.clear();
        state.inFlight.clear();
        state.totalBytes = 0;
        return;
      }
      for (const key of [...state.entries.keys()]) {
        if (key.startsWith(companyPrefix)) deleteCacheKey(state, key);
      }
      for (const key of [...state.inFlight.keys()]) {
        if (key.startsWith(companyPrefix)) state.inFlight.delete(key);
      }
    },
    get size(): number {
      return state.entries.size;
    },
    get totalBytes(): number {
      return state.totalBytes;
    },
  };
}

type ProviderToolIconsCache = ReturnType<typeof createProviderToolIconsCache>;

const iconCacheByDb = new WeakMap<Db, ProviderToolIconsCache>();

function iconCacheKey(companyId: string, sortedConnectionIds: readonly string[]): string {
  return `${companyId}\0${sortedConnectionIds.join(",")}`;
}

function estimateIconEntriesBytes(entries: readonly ProviderToolIconEntry[]): number {
  let bytes = 0;
  for (const entry of entries) {
    bytes += (entry.gatewayToolName.length + (entry.nativeToolName?.length ?? 0)) * 2 + 64;
    for (const icon of entry.icons) {
      bytes += icon.src.length * 2 + (icon.mimeType?.length ?? 0) * 2 + (icon.theme?.length ?? 0) * 2 + 48;
      if (icon.sizes) {
        for (const size of icon.sizes) bytes += size.length * 2 + 16;
      }
    }
  }
  return bytes;
}

function getDbIconCache(db: Db): ProviderToolIconsCache {
  let cache = iconCacheByDb.get(db);
  if (!cache) {
    cache = createProviderToolIconsCache();
    iconCacheByDb.set(db, cache);
  }
  return cache;
}

function deleteCacheKey(cache: DbIconCache, key: string): void {
  const existing = cache.entries.get(key);
  if (!existing) return;
  cache.entries.delete(key);
  cache.totalBytes = Math.max(0, cache.totalBytes - existing.bytes);
}

function pruneExpiredCacheEntries(cache: DbIconCache, now: number): void {
  for (const [entryKey, entry] of cache.entries) {
    if (entry.expiresAt <= now) {
      cache.entries.delete(entryKey);
      cache.totalBytes = Math.max(0, cache.totalBytes - entry.bytes);
    }
  }
}

export function clearCompanyProviderToolIconsCache(db: Db, companyId?: string): void {
  const cache = iconCacheByDb.get(db);
  if (!cache) return;
  cache.clear(companyId ? `${companyId}\0` : undefined);
}

/**
 * Provider icons (SEP-973) for a company's connected tools, keyed the way the
 * tool gateway names them (`mcp.<app>-<connection>:<tool>`), so the task chat
 * can find a transcript row's icon without a request per row. Only tools that
 * declare icons, on connections the caller may see, are listed. Icons are re-sanitized on the way out.
 */
export async function listCompanyProviderToolIcons(db: Db, companyId: string, connectionIds: readonly string[]): Promise<ProviderToolIconEntry[]> {
  if (connectionIds.length === 0) return [];
  const sortedIds = [...new Set(connectionIds)].sort();
  const cache = getDbIconCache(db);
  const key = iconCacheKey(companyId, sortedIds);
  const cached = cache.get(key);
  if (cached) return cached;
  const inFlight = cache.getInFlight(key);
  if (inFlight) return inFlight;
  return cache.trackInFlight(key, async () => {
    const rows = await db.select({
      toolName: toolCatalogEntries.toolName,
      icons: toolCatalogEntries.icons,
      connectionId: toolConnections.id,
      connectionName: toolConnections.name,
      peerToolNamespace: sql<string | null>`CASE WHEN jsonb_typeof(${toolConnections.config}->'paperclipPeerToolNamespace') = 'string' THEN ${toolConnections.config}->>'paperclipPeerToolNamespace' ELSE NULL END`,
      transport: toolConnections.transport,
      applicationKey: toolApplications.applicationKey,
      applicationName: toolApplications.name,
    })
      .from(toolCatalogEntries)
      .innerJoin(toolConnections, eq(toolConnections.id, toolCatalogEntries.connectionId))
      .innerJoin(toolApplications, eq(toolApplications.id, toolCatalogEntries.applicationId))
      .where(and(
        eq(toolCatalogEntries.companyId, companyId),
        eq(toolConnections.companyId, companyId),
        inArray(toolCatalogEntries.connectionId, sortedIds),
        inArray(toolConnections.id, sortedIds),
        isNotNull(toolCatalogEntries.icons),
        eq(toolCatalogEntries.status, "active"),
        ne(toolConnections.status, "archived"),
      ))
      .limit(MAX_ICON_ENTRIES);
    const namespaceByConnectionId = new Map<string, string>();
    const sanitizedIconsByRaw = new Map<string, McpIcon[] | null>();
    const entries: ProviderToolIconEntry[] = [];
    for (const row of rows) {
      const rawIconsKey = JSON.stringify(row.icons);
      let icons = sanitizedIconsByRaw.get(rawIconsKey);
      if (icons === undefined) {
        icons = readMcpIcons(row.icons);
        sanitizedIconsByRaw.set(rawIconsKey, icons);
      }
      if (!icons) continue;
      let namespace = namespaceByConnectionId.get(row.connectionId);
      if (!namespace) {
        namespace = connectionToolNamespace({
          connectionId: row.connectionId,
          transport: row.transport,
          connectionName: row.connectionName,
          config: row.peerToolNamespace ? { paperclipPeerToolNamespace: row.peerToolNamespace } : undefined,
          applicationKey: row.applicationKey,
          applicationName: row.applicationName,
        });
        namespaceByConnectionId.set(row.connectionId, namespace);
      }
      const gatewayToolName = `${namespace}:${slugSegment(row.toolName, "tool")}`;
      entries.push({ gatewayToolName, nativeToolName: assignedToolName(gatewayToolName), icons });
    }
    return entries;
  });
}
