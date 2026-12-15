import { and, eq, inArray, sql } from "drizzle-orm";
import {
  toolCatalogEntries,
  toolConnections,
  toolPolicies,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
} from "@paperclipai/db";
import type { ToolAccessMutationDb } from "./types.js";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

type ProfileEntryLike = {
  selectorType: string;
  effect?: string | null;
  applicationId?: string | null;
  connectionId?: string | null;
  catalogEntryId?: string | null;
  toolName?: string | null;
  riskLevel?: string | null;
  conditions?: Record<string, unknown> | null;
};

type CatalogEntryLike = {
  id: string;
  applicationId: string | null;
  connectionId: string | null;
  toolName: string;
  riskLevel: string | null;
};

function profileEntryMatchesCatalog(
  entry: ProfileEntryLike,
  catalogEntry: CatalogEntryLike,
): boolean {
  if (entry.selectorType === "application") {
    return catalogEntry.applicationId !== null && entry.applicationId === catalogEntry.applicationId;
  }
  if (entry.selectorType === "connection") {
    return catalogEntry.connectionId !== null && entry.connectionId === catalogEntry.connectionId;
  }
  if (entry.selectorType === "catalog_entry") return entry.catalogEntryId === catalogEntry.id;
  if (entry.selectorType === "tool_name") return entry.toolName === catalogEntry.toolName;
  if (entry.selectorType === "risk_level") {
    return catalogEntry.riskLevel !== null && entry.riskLevel === catalogEntry.riskLevel;
  }
  return false;
}

/**
 * Matches runtime profile permission semantics fail-closed: an unconditional
 * exclude blocks the tool, whereas any matching include (catalog_entry,
 * connection, application, tool_name, or risk_level) or `defaultAction: "allow"`
 * means the profile can still permit calls to that tool, so its approval rule
 * must be kept.
 */
export function intentProfileMayPermitCatalogEntry(
  profile: { defaultAction: string },
  entries: readonly ProfileEntryLike[],
  catalogEntry: CatalogEntryLike,
): boolean {
  const matching = entries.filter((entry) => profileEntryMatchesCatalog(entry, catalogEntry));
  const hasUnconditionalExclude = matching.some(
    (entry) => (entry.effect ?? "include") === "exclude"
      && (!entry.conditions || Object.keys(entry.conditions).length === 0),
  );
  if (hasUnconditionalExclude) return false;
  return profile.defaultAction === "allow"
    || matching.some((entry) => (entry.effect ?? "include") === "include");
}

export function connectionIntentProfileScope(profile: {
  profileKey: string;
  metadata: unknown;
}): { connectionId: string; agentId: string } | null {
  const metadata = asRecord(profile.metadata);
  if (
    !metadata
    || metadata.source !== "connection_intent"
    || typeof metadata.connectionId !== "string"
    || typeof metadata.agentId !== "string"
  ) {
    return null;
  }
  if (profile.profileKey !== `connection-intent:${metadata.connectionId}:${metadata.agentId}`) {
    return null;
  }
  return { connectionId: metadata.connectionId, agentId: metadata.agentId };
}

export async function lockConnectionIntentPolicies(
  client: ToolAccessMutationDb,
  companyId: string,
  connectionId: string,
  agentId?: string,
) {
  await client
    .select({ id: toolPolicies.id })
    .from(toolPolicies)
    .where(and(
      eq(toolPolicies.companyId, companyId),
      eq(toolPolicies.policyType, "require_approval"),
      sql`${toolPolicies.config}->>'source' = 'connection_intent'`,
      sql`${toolPolicies.config}->>'connectionId' = ${connectionId}`,
      ...(agentId ? [sql`${toolPolicies.config}->>'agentId' = ${agentId}`] : []),
    ))
    .orderBy(toolPolicies.id)
    .for("no key update");
}

export async function deleteConnectionIntentPolicies(
  client: ToolAccessMutationDb,
  input: {
    companyId: string;
    connectionId: string;
    agentId?: string;
    catalogEntryIds?: readonly string[];
  },
) {
  const conditions = [
    eq(toolPolicies.companyId, input.companyId),
    eq(toolPolicies.policyType, "require_approval"),
    sql`${toolPolicies.config}->>'source' = 'connection_intent'`,
    sql`${toolPolicies.config}->>'connectionId' = ${input.connectionId}`,
  ];
  if (input.agentId) {
    conditions.push(sql`${toolPolicies.config}->>'agentId' = ${input.agentId}`);
  }
  if (input.catalogEntryIds) {
    if (input.catalogEntryIds.length === 0) return;
    conditions.push(
      sql`(${toolPolicies.selectors}->>'catalogEntryId') = any(${sql.param([...input.catalogEntryIds])}::text[])`,
    );
  }
  await client.delete(toolPolicies).where(and(...conditions));
}

async function loadCatalogEntriesById(
  client: ToolAccessMutationDb,
  companyId: string,
  catalogEntryIds: readonly string[],
): Promise<Map<string, CatalogEntryLike>> {
  const uniqueIds = [...new Set(catalogEntryIds)];
  if (uniqueIds.length === 0) return new Map();
  const rows = await client
    .select({
      id: toolCatalogEntries.id,
      // Runtime `loadContext` resolves `ctx.applicationId` from `tool_connections.application_id`
      // whenever a connection is present, overriding `tool_catalog_entries.application_id`.
      // Join `tool_connections` so cleanup evaluates application-scoped entries identically to runtime.
      applicationId: toolConnections.applicationId,
      connectionId: toolCatalogEntries.connectionId,
      toolName: toolCatalogEntries.toolName,
      riskLevel: toolCatalogEntries.riskLevel,
    })
    .from(toolCatalogEntries)
    .innerJoin(
      toolConnections,
      and(
        eq(toolConnections.id, toolCatalogEntries.connectionId),
        eq(toolConnections.companyId, toolCatalogEntries.companyId),
      ),
    )
    .where(and(
      eq(toolCatalogEntries.companyId, companyId),
      inArray(toolCatalogEntries.id, uniqueIds),
    ));
  return new Map(rows.map((row) => [row.id, row]));
}

export async function syncConnectionIntentPoliciesForProfile(
  client: ToolAccessMutationDb,
  companyId: string,
  profile: { id: string; profileKey: string; metadata: unknown; defaultAction: string },
  entries?: readonly ProfileEntryLike[],
) {
  const intentScope = connectionIntentProfileScope(profile);
  if (!intentScope) return;
  const policies = await client
    .select({ id: toolPolicies.id, selectors: toolPolicies.selectors })
    .from(toolPolicies)
    .where(and(
      eq(toolPolicies.companyId, companyId),
      eq(toolPolicies.policyType, "require_approval"),
      sql`${toolPolicies.config}->>'source' = 'connection_intent'`,
      sql`${toolPolicies.config}->>'connectionId' = ${intentScope.connectionId}`,
      sql`${toolPolicies.config}->>'agentId' = ${intentScope.agentId}`,
    ));
  if (policies.length === 0) return;

  const currentEntries = entries ?? await client
    .select({
      selectorType: toolProfileEntries.selectorType,
      effect: toolProfileEntries.effect,
      applicationId: toolProfileEntries.applicationId,
      connectionId: toolProfileEntries.connectionId,
      catalogEntryId: toolProfileEntries.catalogEntryId,
      toolName: toolProfileEntries.toolName,
      riskLevel: toolProfileEntries.riskLevel,
      conditions: toolProfileEntries.conditions,
    })
    .from(toolProfileEntries)
    .where(and(
      eq(toolProfileEntries.companyId, companyId),
      eq(toolProfileEntries.profileId, profile.id),
    ));

  const catalogEntryIds = policies.flatMap((policy) => {
    const id = asRecord(policy.selectors)?.catalogEntryId;
    return typeof id === "string" ? [id] : [];
  });
  const catalogById = await loadCatalogEntriesById(client, companyId, catalogEntryIds);

  const stalePolicyIds = policies
    .filter((policy) => {
      const catalogEntryId = asRecord(policy.selectors)?.catalogEntryId;
      if (typeof catalogEntryId !== "string") return false;
      const catalogEntry = catalogById.get(catalogEntryId);
      if (!catalogEntry) return false;
      return !intentProfileMayPermitCatalogEntry(profile, currentEntries, catalogEntry);
    })
    .map((policy) => policy.id);

  if (stalePolicyIds.length > 0) {
    await client.delete(toolPolicies).where(and(
      eq(toolPolicies.companyId, companyId),
      inArray(toolPolicies.id, stalePolicyIds),
    ));
  }
}

export async function cleanupConnectionIntentPolicyAfterEntryDelete(
  client: ToolAccessMutationDb,
  profile: { id: string; profileKey: string; metadata: unknown; defaultAction: string } | undefined,
  deletedEntry: { companyId: string; profileId: string; effect: string; catalogEntryId: string | null },
) {
  if (!profile || deletedEntry.effect !== "include") return;
  await syncConnectionIntentPoliciesForProfile(client, deletedEntry.companyId, profile);
}

/**
 * Deletes connection_intent require_approval policies for a connection that no
 * longer have an active, agent-bound connection-intent profile that can permit
 * that catalog entry. Issues no writes when no policies are orphaned.
 */
export async function deleteOrphanedConnectionIntentPolicies(
  client: ToolAccessMutationDb,
  companyId: string,
  connectionId: string,
  candidatePolicies: ReadonlyArray<Pick<typeof toolPolicies.$inferSelect, "id" | "selectors" | "config">>,
) {
  if (candidatePolicies.length === 0) return;

  const activeProfiles = await client
    .select({
      id: toolProfiles.id,
      profileKey: toolProfiles.profileKey,
      defaultAction: toolProfiles.defaultAction,
      metadata: toolProfiles.metadata,
    })
    .from(toolProfiles)
    .where(and(
      eq(toolProfiles.companyId, companyId),
      eq(toolProfiles.status, "active"),
      sql`${toolProfiles.metadata}->>'source' = 'connection_intent'`,
      sql`${toolProfiles.metadata}->>'connectionId' = ${connectionId}`,
      sql`jsonb_typeof(${toolProfiles.metadata}->'agentId') = 'string'`,
      sql`${toolProfiles.profileKey} = 'connection-intent:' || ${connectionId} || ':' || (${toolProfiles.metadata}->>'agentId')`,
      sql`exists (select 1 from ${toolProfileBindings} where
        ${toolProfileBindings.companyId} = ${toolProfiles.companyId}
        and ${toolProfileBindings.profileId} = ${toolProfiles.id}
        and ${toolProfileBindings.targetType} = 'agent'
        and ${toolProfileBindings.targetId} = ${toolProfiles.metadata}->>'agentId')`,
    ));

  const profileByAgentId = new Map<string, (typeof activeProfiles)[number]>();
  for (const profile of activeProfiles) {
    const scope = connectionIntentProfileScope(profile);
    if (scope) profileByAgentId.set(scope.agentId, profile);
  }

  const entriesByProfileId = new Map<string, ProfileEntryLike[]>();
  if (activeProfiles.length > 0) {
    const entries = await client
      .select({
        profileId: toolProfileEntries.profileId,
        selectorType: toolProfileEntries.selectorType,
        effect: toolProfileEntries.effect,
        applicationId: toolProfileEntries.applicationId,
        connectionId: toolProfileEntries.connectionId,
        catalogEntryId: toolProfileEntries.catalogEntryId,
        toolName: toolProfileEntries.toolName,
        riskLevel: toolProfileEntries.riskLevel,
        conditions: toolProfileEntries.conditions,
      })
      .from(toolProfileEntries)
      .where(and(
        eq(toolProfileEntries.companyId, companyId),
        inArray(toolProfileEntries.profileId, activeProfiles.map((profile) => profile.id)),
      ));
    for (const entry of entries) {
      const list = entriesByProfileId.get(entry.profileId) ?? [];
      list.push(entry);
      entriesByProfileId.set(entry.profileId, list);
    }
  }

  const catalogEntryIds = candidatePolicies.flatMap((policy) => {
    const id = asRecord(policy.selectors)?.catalogEntryId;
    return typeof id === "string" ? [id] : [];
  });
  const catalogById = await loadCatalogEntriesById(client, companyId, catalogEntryIds);

  const orphanedIds = candidatePolicies
    .filter((policy) => {
      const config = asRecord(policy.config);
      const selectors = asRecord(policy.selectors);
      const agentId = typeof config?.agentId === "string" ? config.agentId : null;
      const catalogEntryId = typeof selectors?.catalogEntryId === "string" ? selectors.catalogEntryId : null;
      if (!agentId || !catalogEntryId) return false;
      const activeProfile = profileByAgentId.get(agentId);
      if (!activeProfile) return true;
      const catalogEntry = catalogById.get(catalogEntryId);
      if (!catalogEntry) return false;
      return !intentProfileMayPermitCatalogEntry(
        activeProfile,
        entriesByProfileId.get(activeProfile.id) ?? [],
        catalogEntry,
      );
    })
    .map((policy) => policy.id);

  if (orphanedIds.length > 0) {
    await client.delete(toolPolicies).where(and(
      eq(toolPolicies.companyId, companyId),
      inArray(toolPolicies.id, orphanedIds),
    ));
  }
}
