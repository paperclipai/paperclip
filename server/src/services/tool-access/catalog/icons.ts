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

type CachedIconList = {
  expiresAt: number;
  entries: ProviderToolIconEntry[];
};

const iconCacheByDb = new WeakMap<Db, Map<string, CachedIconList>>();

function iconCacheKey(companyId: string, sortedConnectionIds: readonly string[]): string {
  return `${companyId}\0${sortedConnectionIds.join(",")}`;
}

function getDbIconCache(db: Db): Map<string, CachedIconList> {
  let cache = iconCacheByDb.get(db);
  if (!cache) {
    cache = new Map();
    iconCacheByDb.set(db, cache);
  }
  return cache;
}

export function clearCompanyProviderToolIconsCache(db: Db, companyId?: string): void {
  const cache = iconCacheByDb.get(db);
  if (!cache) return;
  if (!companyId) {
    cache.clear();
    return;
  }
  const prefix = `${companyId}\0`;
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) cache.delete(key);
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
  const cached = cache.get(key);
  if (cached) {
    if (cached.expiresAt > now) {
      // Refresh insertion order for LRU eviction.
      cache.delete(key);
      cache.set(key, cached);
      return cached.entries;
    }
    cache.delete(key);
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
  if (cache.size >= MAX_ICON_CACHE_ENTRIES) {
    for (const [entryKey, entry] of cache) {
      if (entry.expiresAt <= storedAt) cache.delete(entryKey);
    }
    while (cache.size >= MAX_ICON_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
  }
  cache.set(key, { expiresAt: storedAt + ICON_CACHE_TTL_MS, entries });
  return entries;
}
