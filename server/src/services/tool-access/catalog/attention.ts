import {
  createCatalogById,
  pendingNewToolsForProfile,
  profileCatalogColumns,
} from "../profiles/projection.js";
import { isCompanyManagedProfile } from "../profiles/native-assignment.js";
import {
  readIndexedProfileSummaryEntries,
  type ProfileSummaryEntryProjection,
} from "../profiles/summary-entries.js";
import { and, eq, isNotNull, ne, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { toolActionRequests, toolCatalogEntries, toolConnections, toolInvocations, toolProfiles } from "@paperclipai/db";
import type { ToolConnectionHealthStatus, ToolAppsAttentionResponse } from "@paperclipai/shared";
import { isToolConnectionAttentionHealth } from "@paperclipai/shared";
import { toConnection } from "../connections/projection.js";

function isAttentionHealthStatus(
  status: ToolConnectionHealthStatus,
): boolean {
  return isToolConnectionAttentionHealth(status);
}

export function createToolAppAttention(db: Db, now: () => Date) {
  async function listAppsNeedingAttention(
    companyId: string,
  ): Promise<ToolAppsAttentionResponse> {
    const generatedAt = now();
    const [
      connections,
      quarantinedCounts,
      pendingActionRequestCounts,
      profiles,
      activeCatalog,
    ] = await Promise.all([
      db
        .select()
        .from(toolConnections)
        .where(
          and(
            eq(toolConnections.companyId, companyId),
            ne(toolConnections.status, "archived"),
          ),
        ),
      db
        .select({
          connectionId: toolCatalogEntries.connectionId,
          count: sql<number>`count(*)::int`,
        })
        .from(toolCatalogEntries)
        .where(
          and(
            eq(toolCatalogEntries.companyId, companyId),
            eq(toolCatalogEntries.status, "quarantined"),
          ),
        )
        .groupBy(toolCatalogEntries.connectionId),
      db
        .select({
          connectionId: toolInvocations.connectionId,
          count: sql<number>`count(*)::int`,
        })
        .from(toolActionRequests)
        .innerJoin(
          toolInvocations,
          and(
            eq(toolInvocations.id, toolActionRequests.invocationId),
            eq(toolInvocations.companyId, toolActionRequests.companyId),
          ),
        )
        .where(
          and(
            eq(toolActionRequests.companyId, companyId),
            sql`${toolActionRequests.status} = 'pending'`,
            isNotNull(toolActionRequests.signedArguments),
            isNotNull(toolInvocations.connectionId),
          ),
        )
        .groupBy(toolInvocations.connectionId),
      db
        .select({
          id: toolProfiles.id,
          name: toolProfiles.name,
          status: toolProfiles.status,
          defaultAction: toolProfiles.defaultAction,
          newToolsReviewedAt: toolProfiles.newToolsReviewedAt,
          createdAt: toolProfiles.createdAt,
        })
        .from(toolProfiles)
        .where(
          and(
            eq(toolProfiles.companyId, companyId),
            isCompanyManagedProfile,
            eq(toolProfiles.status, "active"),
            eq(toolProfiles.defaultAction, "deny"),
          ),
        ),
      db
        .select(profileCatalogColumns)
        .from(toolCatalogEntries)
        .where(
          and(
            eq(toolCatalogEntries.companyId, companyId),
            sql`${toolCatalogEntries.status} = 'active'`,
          ),
        ),
    ]);

    const profileIds = profiles.map((profile) => profile.id);
    const profileEntries =
      profileIds.length > 0 && activeCatalog.length > 0
        ? await readIndexedProfileSummaryEntries(db, companyId, profileIds)
        : [];

    const quarantinedCountByConnection = new Map<string, number>();
    for (const row of quarantinedCounts) {
      quarantinedCountByConnection.set(row.connectionId, Number(row.count));
    }
    const pendingActionRequestCountByConnection = new Map<string, number>();
    for (const row of pendingActionRequestCounts) {
      if (!row.connectionId) continue;
      pendingActionRequestCountByConnection.set(row.connectionId, Number(row.count));
    }
    const entriesByProfile = new Map<string, ProfileSummaryEntryProjection[]>();
    for (const { profileId, ...entry } of profileEntries) {
      const list = entriesByProfile.get(profileId);
      if (list) {
        list.push(entry);
      } else {
        entriesByProfile.set(profileId, [entry]);
      }
    }
    const connectionsById = new Map(
      connections.map((connection) => [connection.id, connection]),
    );
    const getCatalogById = createCatalogById(activeCatalog);
    const pendingProfilesByConnection = new Map<
      string,
      Map<
        string,
        { profileId: string; profileName: string; pendingCount: number }
      >
    >();
    for (const profile of profiles) {
      const tools = pendingNewToolsForProfile({
        profile,
        entries: entriesByProfile.get(profile.id) ?? [],
        catalog: activeCatalog,
        catalogById: getCatalogById,
        connectionsById,
      });
      for (const tool of tools) {
        const profileCounts =
          pendingProfilesByConnection.get(tool.connectionId) ?? new Map();
        const existing = profileCounts.get(profile.id) ?? {
          profileId: profile.id,
          profileName: profile.name,
          pendingCount: 0,
        };
        existing.pendingCount += 1;
        profileCounts.set(profile.id, existing);
        pendingProfilesByConnection.set(tool.connectionId, profileCounts);
      }
    }
    const apps = connections.flatMap((connection) => {
      const healthNeedsAttention = isAttentionHealthStatus(
        connection.healthStatus,
      );
      const quarantinedCatalogEntryCount =
        quarantinedCountByConnection.get(connection.id) ?? 0;
      const pendingActionRequestCount =
        pendingActionRequestCountByConnection.get(connection.id) ?? 0;
      const newToolsPendingProfiles = [
        ...(pendingProfilesByConnection.get(connection.id)?.values() ?? []),
      ].sort(
        (a, b) =>
          b.pendingCount - a.pendingCount ||
          a.profileName.localeCompare(b.profileName),
      );
      const newToolsPendingReviewCount = newToolsPendingProfiles.reduce(
        (sum, profile) => sum + profile.pendingCount,
        0,
      );
      const reasons = [
        ...(healthNeedsAttention ? ["health" as const] : []),
        ...(quarantinedCatalogEntryCount > 0
          ? ["quarantined_catalog_entries" as const]
          : []),
        ...(pendingActionRequestCount > 0
          ? ["pending_action_requests" as const]
          : []),
        ...(newToolsPendingReviewCount > 0
          ? ["profile_new_tools" as const]
          : []),
      ];
      return reasons.length > 0
        ? [
            {
              connection: toConnection(connection),
              healthNeedsAttention,
              quarantinedCatalogEntryCount,
              pendingActionRequestCount,
              newToolsPendingReviewCount,
              newToolsPendingProfiles,
              reasons,
            },
          ]
        : [];
    });
    return {
      generatedAt,
      apps,
      totals: {
        connections: apps.length,
        health: apps.filter((app) => app.healthNeedsAttention).length,
        quarantinedCatalogEntries: apps.reduce(
          (sum, app) => sum + app.quarantinedCatalogEntryCount,
          0,
        ),
        pendingActionRequests: apps.reduce(
          (sum, app) => sum + app.pendingActionRequestCount,
          0,
        ),
        newToolsPendingReview: apps.reduce(
          (sum, app) => sum + app.newToolsPendingReviewCount,
          0,
        ),
        newToolsPendingProfiles: apps.reduce(
          (sum, app) => sum + app.newToolsPendingProfiles.length,
          0,
        ),
      },
    };
  }
  return listAppsNeedingAttention;
}
