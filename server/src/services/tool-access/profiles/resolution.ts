import { and, asc, eq, inArray, isNull, or, sql, type AnyColumn, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, teamMembers, teams, toolCatalogEntries, toolProfileBindings, toolProfileEntries, toolProfiles } from "@paperclipai/db";
import type { ToolCatalogEntry, ToolConnection, ToolProfileEffectiveConnectionsView, ToolProfileEffectiveSummary, ToolProfileEffectiveSummaryView, ToolProfileWithDetails } from "@paperclipai/shared";
import { effectiveToolProfileBindings, profileIdsInBindingOrder } from "../../tool-profile-binding-precedence.js";
import { permissionsImplyLowTrust } from "../../../lib/agent-permissions.js";
import { readCachedToolProfileEntriesByProfileIds } from "../../tool-access-read-cache.js";
import { getActorTeamIds, safeTeamUuidSql } from "../../authorization-read-scope.js";
import { isConnectionBlockedForAgent, isProfileBindingAllowedForTrust, readConnectionAccessBoundaries } from "../connection-access-boundary.js";
import { buildProfileDetails, createCatalogById, profileCatalogColumns, profileCatalogMatcher, profileEffectiveConnectionsCatalogColumns, profileEffectiveSummaryCatalogColumns, profileSummaryEntryColumns, projectEffectiveToolProfileConnections, projectEffectiveToolProfileSummary, toProfileBinding, toProfileEntry, toSummaryCatalogEntry, type EffectiveConnectionSummary, type ProfileCatalogEntry, type ProfileEntryMatch, type ProfileCatalogMatch } from "./projection.js";
type ProfileAssignmentDependencies = {
  assertOptionalAgent(companyId: string, agentId: string | null | undefined, label: string): Promise<{ id: string; permissions: unknown } | void>;
  resolveInstalledConnectionsForAgent(companyId: string, agentId: string, options?: { agentVerified?: boolean; view?: "full" | "connections"; lowTrust?: boolean }): Promise<ToolConnection[]>;
  toCatalogEntry(row: typeof toolCatalogEntries.$inferSelect): ToolCatalogEntry;
};

function columnMatchesValues(column: AnyColumn, values: Array<string | null>): SQL | null {
  const distinct = [...new Set(values)];
  if (distinct.length === 0) return null;
  const nonNull = distinct.filter((value): value is string => value !== null);
  const includeNull = distinct.includes(null);
  if (nonNull.length > 0 && includeNull) {
    return or(inArray(column, nonNull), isNull(column)) ?? null;
  }
  if (nonNull.length > 0) {
    return inArray(column, nonNull);
  }
  return isNull(column);
}

function buildIncludeCatalogFilter(entries: ProfileEntryMatch[]): SQL | null {
  const connectionIds: Array<string | null> = [];
  const applicationIds: Array<string | null> = [];
  const catalogEntryIds: Array<string | null> = [];
  const toolNames: Array<string | null> = [];
  const riskLevels: Array<string | null> = [];
  for (const entry of entries) {
    if (entry.selectorType === "connection") connectionIds.push(entry.connectionId);
    else if (entry.selectorType === "application") applicationIds.push(entry.applicationId);
    else if (entry.selectorType === "catalog_entry") catalogEntryIds.push(entry.catalogEntryId);
    else if (entry.selectorType === "tool_name") toolNames.push(entry.toolName);
    else if (entry.selectorType === "risk_level") riskLevels.push(entry.riskLevel);
  }
  const predicates = [
    columnMatchesValues(toolCatalogEntries.connectionId, connectionIds),
    columnMatchesValues(toolCatalogEntries.applicationId, applicationIds),
    columnMatchesValues(toolCatalogEntries.id, catalogEntryIds),
    columnMatchesValues(toolCatalogEntries.toolName, toolNames),
    columnMatchesValues(toolCatalogEntries.riskLevel, riskLevels),
  ].filter((predicate): predicate is SQL => predicate !== null);
  if (predicates.length === 0) return null;
  return predicates.length === 1 ? predicates[0]! : (or(...predicates) ?? null);
}

function catalogValuesContain(column: AnyColumn, values: Array<string | null>) {
  const distinct = [...new Set(values)];
  return sql`(${JSON.stringify(distinct.filter(value => value !== null))}::jsonb ? ${column}::text
    or (${distinct.includes(null)} and ${column} is null))`;
}

function resolveCatalogAccess(
  profiles: Array<Pick<typeof toolProfiles.$inferSelect, "id" | "defaultAction">>,
  entries: Array<ProfileEntryMatch & { profileId: string; effect: string }>,
  catalog: ProfileCatalogMatch[],
) {
  const allowedCatalogIds = new Set<string>();
  const allowedToolNames = new Set<string>();
  const entriesByProfile = new Map<string, typeof entries>();
  for (const entry of entries) {
    const group = entriesByProfile.get(entry.profileId) ?? [];
    group.push(entry);
    entriesByProfile.set(entry.profileId, group);
  }
  for (const profile of profiles) {
    const profileEntries = entriesByProfile.get(profile.id) ?? [];
    const includes = profileEntries.filter(
      (entry) => entry.effect === "include",
    );
    const excludes = profileEntries.filter(
      (entry) => entry.effect === "exclude",
    );
    const included = profileCatalogMatcher(includes);
    const excluded = profileCatalogMatcher(excludes);
    for (const catalogEntry of catalog) {
      if (excluded(catalogEntry)) continue;
      if (
        profile.defaultAction === "allow" ||
        included(catalogEntry)
      ) {
        allowedCatalogIds.add(catalogEntry.id);
        allowedToolNames.add(catalogEntry.toolName);
      }
    }
    for (const entry of includes.filter(
      (item) => item.selectorType === "tool_name" && item.toolName,
    )) {
      const matchingExclude = excludes.some(
        (item) =>
          item.selectorType === "tool_name" &&
          item.toolName === entry.toolName,
      );
      if (!matchingExclude) allowedToolNames.add(entry.toolName!);
    }
  }
  return { allowedCatalogIds, allowedToolNames };
}

export function createToolProfileResolver(db: Db, { assertOptionalAgent, resolveInstalledConnectionsForAgent, toCatalogEntry }: ProfileAssignmentDependencies) {
  function filterInstalledConnectionsForTrust(
    agentId: string,
    installedConnections: ToolConnection[],
    lowTrust: boolean,
    agentTeamIds: readonly string[] = [],
  ): ToolConnection[] {
    if (!lowTrust) return installedConnections;
    const teamIdSet = new Set(agentTeamIds);
    return installedConnections.flatMap((connection) => {
      const directInstalls = connection.installs?.filter(
        (install) =>
          (install.targetType === "agent" && install.targetId === agentId)
          || (install.targetType === "team" && teamIdSet.has(install.targetId)),
      );
      if (!directInstalls || directInstalls.length === 0) return [];
      return [{ ...connection, installs: directInstalls }];
    });
  }

  function teamProfileBindingSql(agentId: string): SQL {
    return sql`(${toolProfileBindings.targetType} = 'team' and exists (
      select 1 from ${teamMembers} tm
      join ${teams} t on t.id = tm.team_id and t.company_id = tm.company_id
      where tm.company_id = ${toolProfileBindings.companyId}
        and tm.team_id = ${safeTeamUuidSql(sql`${toolProfileBindings.targetId}`)}
        and tm.subject_type = 'agent'
        and tm.subject_id = ${agentId}
        and t.archived_at is null
    ))`;
  }

  async function readEffectiveProfileState(
    companyId: string,
    agentId: string,
    options?: { lowTrust?: boolean },
  ) {
    const [agentRow, rawMatchingBindings] = await Promise.all([
      assertOptionalAgent(
        companyId,
        agentId,
        "Tool profile effective agent",
      ),
      db
        .select()
        .from(toolProfileBindings)
        .where(and(eq(toolProfileBindings.companyId, companyId), or(
          and(eq(toolProfileBindings.targetType, "company"), eq(toolProfileBindings.targetId, companyId)),
          and(eq(toolProfileBindings.targetType, "agent"), eq(toolProfileBindings.targetId, agentId)),
          teamProfileBindingSql(agentId),
        )))
        .orderBy(
          asc(toolProfileBindings.priority),
          asc(toolProfileBindings.createdAt),
        ),
    ]);
    const lowTrust = Boolean(options?.lowTrust) || permissionsImplyLowTrust(agentRow?.permissions);
    const matchingBindings = lowTrust
      ? rawMatchingBindings.filter((binding) => isProfileBindingAllowedForTrust(binding.targetType, lowTrust))
      : rawMatchingBindings;
    const candidateProfileIds = profileIdsInBindingOrder(matchingBindings);
    if (candidateProfileIds.length === 0) return { bindings: [], activeProfiles: [], lowTrust };
    const candidateProfiles = await db
      .select()
      .from(toolProfiles)
      .where(
        and(
          eq(toolProfiles.companyId, companyId),
          inArray(toolProfiles.id, candidateProfileIds),
        ),
      );
    const bindings = effectiveToolProfileBindings(
      matchingBindings,
      candidateProfiles,
    );
    const profileIds = profileIdsInBindingOrder(bindings);
    const profilesById = new Map(
      candidateProfiles.map((profile) => [profile.id, profile]),
    );
    const activeProfiles = profileIds
      .map((profileId) => profilesById.get(profileId) ?? null)
      .filter((profile): profile is typeof toolProfiles.$inferSelect =>
        Boolean(profile && profile.status === "active"),
      );
    return { bindings, activeProfiles, lowTrust };
  }

  async function readBlockedConnectionIds(
    companyId: string,
    agentId: string,
    connectionIds: readonly string[],
    installedConnections: ReadonlyArray<Pick<EffectiveConnectionSummary, "id">>,
    lowTrust = false,
  ): Promise<Set<string>> {
    const installedIds = new Set(installedConnections.map((connection) => connection.id));
    const uninstalledConnectionIds = [...new Set(
      connectionIds.filter((connectionId) => !installedIds.has(connectionId)),
    )];
    if (uninstalledConnectionIds.length === 0) return new Set();
    if (lowTrust) return new Set(uninstalledConnectionIds);
    const boundaries = await readConnectionAccessBoundaries(db, {
      companyId,
      agentId,
      connectionIds: uninstalledConnectionIds,
    });
    const blockedConnectionIds = new Set<string>();
    for (const [connectionId, boundary] of boundaries.entries()) {
      if (isConnectionBlockedForAgent(boundary, lowTrust)) {
        blockedConnectionIds.add(connectionId);
      }
    }
    return blockedConnectionIds;
  }

  async function filterCatalogByConnectionInstalls<T extends { connectionId: string }>(
    companyId: string,
    agentId: string,
    catalog: T[],
    installedConnections: ToolConnection[],
    lowTrust = false,
  ): Promise<T[]> {
    if (catalog.length === 0) return catalog;
    const blockedConnectionIds = await readBlockedConnectionIds(
      companyId,
      agentId,
      catalog.map((entry) => entry.connectionId),
      installedConnections,
      lowTrust,
    );
    if (blockedConnectionIds.size === 0) return catalog;
    return catalog.filter((entry) => !blockedConnectionIds.has(entry.connectionId));
  }

  async function resolveCompanyAgentIdsForBindings(
    companyId: string,
    verifiedAgentId: string,
    bindings: Array<Pick<typeof toolProfileBindings.$inferSelect, "targetType" | "targetId">>,
  ): Promise<string[]> {
    const hasCompanyBinding = bindings.some(
      (binding) => binding.targetType === "company" && binding.targetId === companyId,
    );
    if (hasCompanyBinding) {
      const companyAgents = await db
        .select({ id: agents.id })
        .from(agents)
        .where(eq(agents.companyId, companyId));
      return companyAgents.map((agent) => agent.id);
    }
    return [verifiedAgentId];
  }

  async function loadEffectiveProfileStateWithInstalled(
    companyId: string,
    agentId: string,
    options?: { lowTrust?: boolean },
  ) {
    const installedConnectionsPromise = resolveInstalledConnectionsForAgent(
      companyId,
      agentId,
      { agentVerified: true, ...(options?.lowTrust ? { lowTrust: true } : {}) },
    );
    installedConnectionsPromise.catch(() => undefined);
    try {
      const state = await readEffectiveProfileState(companyId, agentId, options);
      const filteredInstalledConnectionsPromise = installedConnectionsPromise.then(async (connections) => {
        const hasTeamInstall =
          state.lowTrust &&
          connections.some((connection) =>
            connection.installs?.some((install) => install.targetType === "team"),
          );
        const agentTeamIds = hasTeamInstall
          ? await getActorTeamIds(db, companyId, "agent", agentId)
          : [];
        return filterInstalledConnectionsForTrust(agentId, connections, state.lowTrust, agentTeamIds);
      });
      filteredInstalledConnectionsPromise.catch(() => undefined);
      return { ...state, installedConnectionsPromise: filteredInstalledConnectionsPromise };
    } catch (error) {
      await installedConnectionsPromise.catch(() => undefined);
      throw error;
    }
  }

  async function resolveEligibleAccess<TEntry extends ProfileCatalogMatch>(input: {
    companyId: string;
    agentId: string;
    activeProfiles: Array<Pick<typeof toolProfiles.$inferSelect, "id" | "defaultAction">>;
    entries: Array<ProfileEntryMatch & { profileId: string; effect: string }>;
    catalog: TEntry[];
    installedConnections: ToolConnection[];
    lowTrust: boolean;
  }) {
    const eligibleCatalog = await filterCatalogByConnectionInstalls(
      input.companyId,
      input.agentId,
      input.catalog,
      input.installedConnections,
      input.lowTrust,
    );
    const { allowedCatalogIds, allowedToolNames } = resolveCatalogAccess(
      input.activeProfiles,
      input.entries,
      eligibleCatalog,
    );
    return { eligibleCatalog, allowedCatalogIds, allowedToolNames };
  }

  async function resolveEffectiveProfiles<TEntry extends ProfileCatalogEntry, TAllowedTool>(
    companyId: string,
    agentId: string,
    loadCatalog: () => PromiseLike<TEntry[]>,
    toAllowedTool: (entry: TEntry) => TAllowedTool,
    options?: { lowTrust?: boolean },
  ): Promise<Omit<ToolProfileEffectiveSummary, "allowedTools"> & { allowedTools: TAllowedTool[] }> {
    const { bindings, activeProfiles, lowTrust, installedConnectionsPromise } =
      await loadEffectiveProfileStateWithInstalled(companyId, agentId, options);
    if (activeProfiles.length === 0) {
      return {
        agentId,
        profiles: [],
        entries: [],
        bindings: bindings.map(toProfileBinding),
        allowedTools: [],
        allowedToolNames: [],
        installedConnections: await installedConnectionsPromise,
      };
    }
    const activeProfileIds = activeProfiles.map((profile) => profile.id);
    const [entries, catalog, agentIds, installedConnections] = await Promise.all([
      readCachedToolProfileEntriesByProfileIds(db, companyId, activeProfileIds).then((rows) =>
        [...rows].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()),
      ),
      loadCatalog(),
      resolveCompanyAgentIdsForBindings(companyId, agentId, bindings),
      installedConnectionsPromise,
    ]);
    const entriesByProfile = new Map<
      string,
      Array<typeof toolProfileEntries.$inferSelect>
    >();
    for (const entry of entries) {
      const list = entriesByProfile.get(entry.profileId) ?? [];
      list.push(entry);
      entriesByProfile.set(entry.profileId, list);
    }
    const bindingsByProfile = new Map<
      string,
      Array<typeof toolProfileBindings.$inferSelect>
    >();
    for (const binding of bindings) {
      const list = bindingsByProfile.get(binding.profileId) ?? [];
      list.push(binding);
      bindingsByProfile.set(binding.profileId, list);
    }
    const { eligibleCatalog, allowedCatalogIds, allowedToolNames } = await resolveEligibleAccess({
      companyId,
      agentId,
      activeProfiles,
      entries,
      catalog,
      installedConnections,
      lowTrust,
    });
    const getCatalogById = createCatalogById(eligibleCatalog);
    const details: ToolProfileWithDetails[] = activeProfiles.map((profile) =>
      buildProfileDetails({
        profile,
        entries: entriesByProfile.get(profile.id) ?? [],
        bindings: bindingsByProfile.get(profile.id) ?? [],
        catalog: eligibleCatalog,
        catalogById: getCatalogById,
        agentIds,
      }),
    );
    const allowedTools = eligibleCatalog
      .filter((entry) => allowedCatalogIds.has(entry.id))
      .map(toAllowedTool);
    return {
      agentId,
      profiles: details,
      entries: entries.map(toProfileEntry),
      bindings: bindings.map(toProfileBinding),
      allowedTools,
      allowedToolNames: [...allowedToolNames].sort((a, b) =>
        a.localeCompare(b),
      ),
      installedConnections,
    };
  }
  async function getConnectionAssignmentsForAgent(
    companyId: string,
    agentId: string,
    connectionIds: string[],
    options?: { lowTrust?: boolean },
  ) {
    const { activeProfiles, lowTrust, installedConnectionsPromise } =
      await loadEffectiveProfileStateWithInstalled(companyId, agentId, options);
    if (activeProfiles.length === 0 || connectionIds.length === 0) {
      return { allowedConnectionIds: [], installedConnections: await installedConnectionsPromise };
    }
    const [catalog, installedConnections] = await Promise.all([
      db.select(profileEffectiveConnectionsCatalogColumns).from(toolCatalogEntries).where(and(
        eq(toolCatalogEntries.companyId, companyId), sql`${toolCatalogEntries.status} = 'active'`, inArray(toolCatalogEntries.connectionId, connectionIds),
      )),
      installedConnectionsPromise,
    ]);
    const entries = catalog.length === 0 ? [] : await db.select({
      profileId: toolProfileEntries.profileId,
      ...profileSummaryEntryColumns,
    }).from(toolProfileEntries).where(and(
      eq(toolProfileEntries.companyId, companyId), inArray(toolProfileEntries.profileId, activeProfiles.map(profile => profile.id)),
      or(
        and(eq(toolProfileEntries.selectorType, "application"), catalogValuesContain(toolProfileEntries.applicationId, catalog.map(entry => entry.applicationId))),
        and(eq(toolProfileEntries.selectorType, "connection"), catalogValuesContain(toolProfileEntries.connectionId, catalog.map(entry => entry.connectionId))),
        and(eq(toolProfileEntries.selectorType, "catalog_entry"), catalogValuesContain(toolProfileEntries.catalogEntryId, catalog.map(entry => entry.id))),
        and(eq(toolProfileEntries.selectorType, "tool_name"), catalogValuesContain(toolProfileEntries.toolName, catalog.map(entry => entry.toolName))),
        and(eq(toolProfileEntries.selectorType, "risk_level"), catalogValuesContain(toolProfileEntries.riskLevel, catalog.map(entry => entry.riskLevel))),
      ),
    ));
    const { eligibleCatalog, allowedCatalogIds } = await resolveEligibleAccess({
      companyId,
      agentId,
      activeProfiles,
      entries,
      catalog,
      installedConnections,
      lowTrust,
    });
    return {
      allowedConnectionIds: [...new Set(eligibleCatalog.filter(entry => allowedCatalogIds.has(entry.id)).map(entry => entry.connectionId))],
      installedConnections,
    };
  }

  function loadActiveProfileCatalog(companyId: string) {
    return db
      .select(profileCatalogColumns)
      .from(toolCatalogEntries)
      .where(and(
        eq(toolCatalogEntries.companyId, companyId),
        sql`${toolCatalogEntries.status} = 'active'`,
      ))
      .orderBy(asc(toolCatalogEntries.toolName));
  }

  async function filterAllowedConnectionIdsByInstalls(
    companyId: string,
    agentId: string,
    candidateConnectionIds: readonly string[],
    installedConnections: ReadonlyArray<Pick<EffectiveConnectionSummary, "id">>,
    lowTrust = false,
  ): Promise<string[]> {
    const uniqueCandidates = [...new Set(candidateConnectionIds)];
    if (uniqueCandidates.length === 0) return [];
    const blockedConnectionIds = await readBlockedConnectionIds(
      companyId,
      agentId,
      uniqueCandidates,
      installedConnections,
      lowTrust,
    );
    if (blockedConnectionIds.size === 0) return uniqueCandidates;
    return uniqueCandidates.filter((connectionId) => !blockedConnectionIds.has(connectionId));
  }

  async function readEffectiveProfileConnectionsStateWithInstalled(companyId: string, agentId: string) {
    const installedConnectionsPromise = resolveInstalledConnectionsForAgent(
      companyId,
      agentId,
      { agentVerified: true, view: "connections" },
    );
    installedConnectionsPromise.catch(() => undefined);
    try {
      const [agentRow, rawJoinedRows] = await Promise.all([
        assertOptionalAgent(
          companyId,
          agentId,
          "Tool profile effective agent",
        ),
        db
          .select({
            profileId: toolProfileBindings.profileId,
            targetType: toolProfileBindings.targetType,
            targetId: toolProfileBindings.targetId,
            priority: toolProfileBindings.priority,
            createdAt: toolProfileBindings.createdAt,
            profileKey: toolProfiles.profileKey,
            metadata: toolProfiles.metadata,
            status: toolProfiles.status,
            defaultAction: toolProfiles.defaultAction,
          })
          .from(toolProfileBindings)
          .innerJoin(
            toolProfiles,
            and(
              eq(toolProfiles.id, toolProfileBindings.profileId),
              eq(toolProfiles.companyId, companyId),
            ),
          )
          .where(and(eq(toolProfileBindings.companyId, companyId), or(
            and(eq(toolProfileBindings.targetType, "company"), eq(toolProfileBindings.targetId, companyId)),
            and(eq(toolProfileBindings.targetType, "agent"), eq(toolProfileBindings.targetId, agentId)),
            teamProfileBindingSql(agentId),
          )))
          .orderBy(
            asc(toolProfileBindings.priority),
            asc(toolProfileBindings.createdAt),
          ),
      ]);
      const lowTrust = permissionsImplyLowTrust(agentRow?.permissions);
      const joinedRows = lowTrust
        ? rawJoinedRows.filter((row) => isProfileBindingAllowedForTrust(row.targetType, lowTrust))
        : rawJoinedRows;
      if (joinedRows.length === 0) {
        return { activeProfiles: [], lowTrust, installedConnectionsPromise };
      }
      const profilesById = new Map<
        string,
        Pick<typeof toolProfiles.$inferSelect, "id" | "profileKey" | "metadata" | "status" | "defaultAction">
      >();
      for (const row of joinedRows) {
        if (!profilesById.has(row.profileId)) {
          profilesById.set(row.profileId, {
            id: row.profileId,
            profileKey: row.profileKey,
            metadata: row.metadata,
            status: row.status,
            defaultAction: row.defaultAction,
          });
        }
      }
      const bindings = effectiveToolProfileBindings(
        joinedRows,
        [...profilesById.values()],
      );
      const profileIds = profileIdsInBindingOrder(bindings);
      const activeProfiles = profileIds
        .map((profileId) => profilesById.get(profileId) ?? null)
        .filter((profile): profile is Pick<typeof toolProfiles.$inferSelect, "id" | "profileKey" | "metadata" | "status" | "defaultAction"> =>
          Boolean(profile && profile.status === "active"),
        );
      return { activeProfiles, lowTrust, installedConnectionsPromise };
    } catch (error) {
      await installedConnectionsPromise.catch(() => undefined);
      throw error;
    }
  }

  async function getEffectiveProfileConnectionsForAgent(
    companyId: string,
    agentId: string,
  ): Promise<ToolProfileEffectiveConnectionsView> {
    const { activeProfiles, lowTrust, installedConnectionsPromise } =
      await readEffectiveProfileConnectionsStateWithInstalled(companyId, agentId);
    if (activeProfiles.length === 0) {
      return projectEffectiveToolProfileConnections({
        agentId,
        profileIds: [],
        allowedConnectionIds: [],
        installedConnections: await installedConnectionsPromise,
      });
    }
    const activeProfileIds = activeProfiles.map((profile) => profile.id);
    const [entries, installedConnections] = await Promise.all([
      readCachedToolProfileEntriesByProfileIds(db, companyId, activeProfileIds),
      installedConnectionsPromise,
    ]);

    const hasAllowDefault = activeProfiles.some((profile) => profile.defaultAction === "allow");
    const includeEntries = entries.filter((entry) => entry.effect === "include");
    const hasPerToolRule = entries.some(
      (entry) =>
        entry.selectorType === "catalog_entry"
        || entry.selectorType === "tool_name"
        || entry.selectorType === "risk_level",
    );

    let candidateAllowedConnectionIds: string[];
    if (!hasAllowDefault && includeEntries.length === 0) {
      candidateAllowedConnectionIds = [];
    } else if (!hasPerToolRule) {
      const includeFilter = hasAllowDefault ? undefined : buildIncludeCatalogFilter(includeEntries);
      if (!hasAllowDefault && !includeFilter) {
        candidateAllowedConnectionIds = [];
      } else {
        const distinctPairs = await db
          .selectDistinct({
            connectionId: toolCatalogEntries.connectionId,
            applicationId: toolCatalogEntries.applicationId,
          })
          .from(toolCatalogEntries)
          .where(
            and(
              eq(toolCatalogEntries.companyId, companyId),
              sql`${toolCatalogEntries.status} = 'active'`,
              ...(includeFilter ? [includeFilter] : []),
            ),
          );
        const syntheticCatalog: ProfileCatalogMatch[] = distinctPairs.map((pair, idx) => ({
          id: `${idx}:${pair.connectionId}`,
          connectionId: pair.connectionId,
          applicationId: pair.applicationId,
          toolName: "",
          riskLevel: "read",
        }));
        const { allowedCatalogIds } = resolveCatalogAccess(
          activeProfiles,
          entries,
          syntheticCatalog,
        );
        candidateAllowedConnectionIds = syntheticCatalog
          .filter((entry) => allowedCatalogIds.has(entry.id))
          .map((entry) => entry.connectionId);
      }
    } else {
      const includeFilter = hasAllowDefault ? undefined : buildIncludeCatalogFilter(includeEntries);
      if (!hasAllowDefault && !includeFilter) {
        candidateAllowedConnectionIds = [];
      } else if (!hasAllowDefault && entries.every((entry) => entry.effect === "include")) {
        const distinctConnections = await db
          .selectDistinct({
            connectionId: toolCatalogEntries.connectionId,
          })
          .from(toolCatalogEntries)
          .where(
            and(
              eq(toolCatalogEntries.companyId, companyId),
              sql`${toolCatalogEntries.status} = 'active'`,
              includeFilter!,
            ),
          );
        candidateAllowedConnectionIds = distinctConnections.map((row) => row.connectionId);
      } else {
        const catalog = await db
          .select(profileEffectiveConnectionsCatalogColumns)
          .from(toolCatalogEntries)
          .where(
            and(
              eq(toolCatalogEntries.companyId, companyId),
              sql`${toolCatalogEntries.status} = 'active'`,
              ...(includeFilter ? [includeFilter] : []),
            ),
          );
        const { allowedCatalogIds } = resolveCatalogAccess(
          activeProfiles,
          entries,
          catalog,
        );
        candidateAllowedConnectionIds = catalog
          .filter((entry) => allowedCatalogIds.has(entry.id))
          .map((entry) => entry.connectionId);
      }
    }

    const allowedConnectionIds = await filterAllowedConnectionIdsByInstalls(
      companyId,
      agentId,
      candidateAllowedConnectionIds,
      installedConnections,
      lowTrust,
    );

    return projectEffectiveToolProfileConnections({
      agentId,
      profileIds: activeProfileIds,
      allowedConnectionIds,
      installedConnections,
    });
  }

  async function getEffectiveProfilesForAgent(
    companyId: string,
    agentId: string,
    options: { view: "connections" },
  ): Promise<ToolProfileEffectiveConnectionsView>;
  async function getEffectiveProfilesForAgent(
    companyId: string,
    agentId: string,
    options: { view: "summary" },
  ): Promise<ToolProfileEffectiveSummaryView>;
  async function getEffectiveProfilesForAgent(
    companyId: string,
    agentId: string,
    options?: { view?: "full" },
  ): Promise<ToolProfileEffectiveSummary>;
  async function getEffectiveProfilesForAgent(
    companyId: string,
    agentId: string,
    options?: { view?: "connections" | "summary" | "full" },
  ): Promise<ToolProfileEffectiveSummary | ToolProfileEffectiveSummaryView | ToolProfileEffectiveConnectionsView>;
  async function getEffectiveProfilesForAgent(
    companyId: string,
    agentId: string,
    options?: { view?: "connections" | "summary" | "full" },
  ): Promise<ToolProfileEffectiveSummary | ToolProfileEffectiveSummaryView | ToolProfileEffectiveConnectionsView> {
    if (options?.view === "connections") {
      return getEffectiveProfileConnectionsForAgent(companyId, agentId);
    }
    const resolved = await resolveEffectiveProfiles(
      companyId,
      agentId,
      () => loadActiveProfileCatalog(companyId),
      (entry) => entry.id,
    );
    const allowedIds = resolved.allowedTools;
    if (allowedIds.length === 0) {
      const emptyResult = { ...resolved, allowedTools: [] };
      return options?.view === "summary"
        ? projectEffectiveToolProfileSummary(emptyResult)
        : emptyResult;
    }
    if (options?.view === "summary") {
      const summaryRows = await db
        .select(profileEffectiveSummaryCatalogColumns)
        .from(toolCatalogEntries)
        .where(and(
          eq(toolCatalogEntries.companyId, companyId),
          inArray(toolCatalogEntries.id, allowedIds),
        ));
      const rowsById = new Map(summaryRows.map((row) => [row.id, row]));
      const allowedTools = allowedIds
        .map((id) => rowsById.get(id))
        .filter((row): row is NonNullable<typeof row> => row !== undefined)
        .map(toSummaryCatalogEntry);
      return projectEffectiveToolProfileSummary({ ...resolved, allowedTools });
    }
    const fullRows = await db
      .select()
      .from(toolCatalogEntries)
      .where(and(
        eq(toolCatalogEntries.companyId, companyId),
        inArray(toolCatalogEntries.id, allowedIds),
      ));
    const rowsById = new Map(fullRows.map((row) => [row.id, row]));
    const allowedTools = allowedIds
      .map((id) => rowsById.get(id))
      .filter((row): row is NonNullable<typeof row> => row !== undefined)
      .map(toCatalogEntry);
    return { ...resolved, allowedTools };
  }

  return {
    getConnectionAssignmentsForAgent,
    getEffectiveProfilesForAgent,

    getEffectiveToolAssignmentsForAgent: (
      companyId: string,
      agentId: string,
      options?: { lowTrust?: boolean },
    ) =>
      resolveEffectiveProfiles(
        companyId,
        agentId,
        () => loadActiveProfileCatalog(companyId),
        ({ id, applicationId, connectionId, toolName }) => ({ id, applicationId, connectionId, toolName }),
        options,
      )
  };
}
