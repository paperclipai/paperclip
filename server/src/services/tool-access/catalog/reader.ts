import { singleFlight } from "../single-flight.js";
import type { ActorInfo } from "../types.js";
import { descriptorHash } from "../../tool-catalog-hash.js";
import { nativeProviderCatalogFor } from "../../native-provider-catalogs.js";
import { restConnectorFor } from "../../connectors/rest-registry.js";
import { desc, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { toolCatalogEntries, toolConnections } from "@paperclipai/db";
import type { ToolCatalogEntry } from "@paperclipai/shared";
import { isUuidLike } from "@paperclipai/shared";

import { logger } from "../../../middleware/logger.js";
import { isIdleTaskDrainActive, trackIdleWork } from "../../task-admission.js";
import { isConnectionAwaitingFirstSignIn } from "../connections/first-sign-in.js";
import type { RefreshConnectionCatalog } from "./contracts.js";
export function createToolCatalogReader(db: Db, options: { catalogCacheTtlMs?: number }, now: () => Date, getConnectionRow: (idOrUid: string, companyId?: string) => Promise<typeof toolConnections.$inferSelect>, refreshCatalog: RefreshConnectionCatalog, toCatalogEntryForConnection: (row: typeof toolCatalogEntries.$inferSelect, connection: typeof toolConnections.$inferSelect) => ToolCatalogEntry) {
  const catalogRefreshFlights = new Map<string, Promise<unknown>>();
  const catalogCacheTtlMs = Math.max(
    0,
    options.catalogCacheTtlMs ?? 15 * 60 * 1000,
  );
  return {
    listCatalog: async (
      connectionId: string,
      companyId?: string,
      actor?: ActorInfo,
      existingConnection?: typeof toolConnections.$inferSelect,
      listOptions?: { staleWhileRevalidate?: boolean; prefetchCatalog?: boolean },
    ): Promise<ToolCatalogEntry[]> => {
      const canPrefetchCatalog =
        !existingConnection
        && Boolean(listOptions?.prefetchCatalog)
        && isUuidLike(connectionId);
      let connection: typeof toolConnections.$inferSelect;
      let rows: Array<typeof toolCatalogEntries.$inferSelect>;
      if (canPrefetchCatalog) {
        const catalogPromise = db
          .select()
          .from(toolCatalogEntries)
          .where(eq(toolCatalogEntries.connectionId, connectionId))
          .orderBy(desc(toolCatalogEntries.updatedAt))
          .then((result) => result);
        catalogPromise.catch(() => undefined);
        [connection, rows] = await Promise.all([
          getConnectionRow(connectionId, companyId),
          catalogPromise,
        ]);
        if (connection.id !== connectionId) {
          rows = await db
            .select()
            .from(toolCatalogEntries)
            .where(eq(toolCatalogEntries.connectionId, connection.id))
            .orderBy(desc(toolCatalogEntries.updatedAt));
        }
      } else {
        connection =
          existingConnection
          && (existingConnection.id === connectionId || existingConnection.uid === connectionId)
          && (companyId === undefined || existingConnection.companyId === companyId)
            ? existingConnection
            : await getConnectionRow(connectionId, companyId);
        rows = await db
          .select()
          .from(toolCatalogEntries)
          .where(eq(toolCatalogEntries.connectionId, connection.id))
          .orderBy(desc(toolCatalogEntries.updatedAt));
      }
      // Native provider catalogs change with the deployed code. Upgrade saved
      // connections too; an earlier catalog must not survive merely because
      // REST discovery has no remote MCP cache timer.
      const nativeProvider = nativeProviderCatalogFor(connection);
      const restConnector = restConnectorFor(connection);
      const nativeRest = Boolean(nativeProvider || restConnector);
      const rowsByName = new Map(rows.map((row) => [row.toolName, row]));
      const nativeCatalogChanged = Boolean(nativeProvider) && connection.status === "active" && (
        rows.some((row) => row.status !== "removed" && !nativeProvider!.isToolName(row.toolName))
        || nativeProvider!.tools.some((tool) => {
          const existing = rowsByName.get(tool.name);
          return !existing || existing.versionHash !== descriptorHash(tool, nativeProvider!.risk(tool.name));
        })
      );
      const restCatalogChanged = restConnector && connection.status === "active" && (
        rows.some(row => row.status !== "removed" && !restConnector.tools.some(tool => tool.name === row.toolName))
        || restConnector.tools.some(tool => {
          const existing = rowsByName.get(tool.name);
          return !existing || !restConnector.isCurrent(existing);
        })
      );
      const awaitingFirstSignIn =
        connection.transport === "mcp_remote" &&
        rows.length === 0 &&
        (await isConnectionAwaitingFirstSignIn(db, connection));
      const cacheExpired = nativeCatalogChanged || restCatalogChanged || (
        !awaitingFirstSignIn &&
        connection.transport === "mcp_remote" &&
        connection.status !== "archived" &&
        (rows.length === 0 ||
          !connection.lastCatalogRefreshAt ||
          connection.lastCatalogRefreshAt.getTime() <=
            now().getTime() - catalogCacheTtlMs));
      if (cacheExpired) {
        const triggerRefresh = () =>
          singleFlight(catalogRefreshFlights, connection.id, () =>
            trackIdleWork(
              refreshCatalog(connection.id, nativeRest && actor ? actor : {
                actorType: "system",
                actorId: "tool_catalog_cache",
              }),
            ),
          );
        const canServeStaleWhileRevalidate =
          Boolean(listOptions?.staleWhileRevalidate)
          && rows.length > 0
          && !nativeCatalogChanged
          && !restCatalogChanged;
        if (canServeStaleWhileRevalidate) {
          if (!isIdleTaskDrainActive()) {
            void triggerRefresh().catch((error) => {
              logger.debug(
                { err: error, connectionId: connection.id },
                "Background tool catalog refresh failed; served stale catalog",
              );
            });
          }
        } else {
          try {
            await triggerRefresh();
            rows = await db
              .select()
              .from(toolCatalogEntries)
              .where(eq(toolCatalogEntries.connectionId, connection.id))
              .orderBy(desc(toolCatalogEntries.updatedAt));
          } catch (error) {
            // A stale catalog remains useful when the remote server is temporarily
            // unavailable. Empty caches still fail so callers never mistake “no
            // actions discovered” for a successful lookup.
            if (rows.length === 0) throw error;
          }
        }
      }
      // Even failed discovery must not keep retired native tools visible.
      // Their database rows remain available to historical invocation records.
      return rows
        .filter((row) => !nativeRest || (row.status !== "removed" && (
          nativeProvider ? nativeProvider.isToolName(row.toolName) : restConnector!.tools.some(tool => tool.name === row.toolName)
        )))
        .map((row) => toCatalogEntryForConnection(row, connection));
    }
  };
}
