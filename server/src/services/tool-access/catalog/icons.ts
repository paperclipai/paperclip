import { and, eq, inArray, isNotNull, ne } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { toolApplications, toolCatalogEntries, toolConnections } from "@paperclipai/db";
import { readMcpIcons, type ProviderToolIconEntry } from "@paperclipai/shared";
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
  totalBytes: number;
};

const iconCacheByDb = new WeakMap<Db, DbIconCache>();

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

function getDbIconCache(db: Db): DbIconCache {
  let cache = iconCacheByDb.get(db);
  if (!cache) {
    cache = { entries: new Map(), totalBytes: 0 };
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
  if (!companyId) {
    cache.entries.clear();
    cache.totalBytes = 0;
    return;
  }
  const prefix = `${companyId}\0`;
  for (const key of [...cache.entries.keys()]) {
    if (key.startsWith(prefix)) deleteCacheKey(cache, key);
  }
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
  const now = Date.now();
  const cached = cache.entries.get(key);
  if (cached) {
    if (cached.expiresAt > now) {
      // Refresh insertion order for LRU eviction.
      cache.entries.delete(key);
      cache.entries.set(key, cached);
      return cached.entries;
    }
    deleteCacheKey(cache, key);
  }
  const rows = await db.select({
    toolName: toolCatalogEntries.toolName,
    icons: toolCatalogEntries.icons,
    connectionId: toolConnections.id,
    connectionName: toolConnections.name,
    connectionConfig: toolConnections.config,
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
      inArray(toolConnections.id, sortedIds),
      isNotNull(toolCatalogEntries.icons),
      eq(toolCatalogEntries.status, "active"),
      ne(toolConnections.status, "archived"),
    ))
    .limit(MAX_ICON_ENTRIES);
  const entries = rows.flatMap((row) => {
    const icons = readMcpIcons(row.icons);
    if (!icons) return [];
    const namespace = connectionToolNamespace({
      connectionId: row.connectionId, transport: row.transport, connectionName: row.connectionName,
      config: row.connectionConfig, applicationKey: row.applicationKey, applicationName: row.applicationName,
    });
    const gatewayToolName = `${namespace}:${slugSegment(row.toolName, "tool")}`;
    return [{ gatewayToolName, nativeToolName: assignedToolName(gatewayToolName), icons }];
  });
  const storedAt = Date.now();
  pruneExpiredCacheEntries(cache, storedAt);
  const entryBytes = estimateIconEntriesBytes(entries);
  if (entryBytes <= MAX_ICON_CACHE_ENTRY_BYTES) {
    deleteCacheKey(cache, key);
    while (
      cache.entries.size >= MAX_ICON_CACHE_ENTRIES
      || (cache.entries.size > 0 && cache.totalBytes + entryBytes > MAX_ICON_CACHE_BYTES)
    ) {
      const oldestKey = cache.entries.keys().next().value;
      if (oldestKey === undefined) break;
      deleteCacheKey(cache, oldestKey);
    }
    cache.entries.set(key, { expiresAt: storedAt + ICON_CACHE_TTL_MS, bytes: entryBytes, entries });
    cache.totalBytes += entryBytes;
  }
  return entries;
}
