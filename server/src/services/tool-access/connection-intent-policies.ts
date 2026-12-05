import { and, eq, inArray, sql } from "drizzle-orm";
import {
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
    keepCatalogEntryIds?: readonly string[];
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
  if (input.keepCatalogEntryIds && input.keepCatalogEntryIds.length > 0) {
    conditions.push(
      sql`(${toolPolicies.selectors}->>'catalogEntryId' is null or not ((${toolPolicies.selectors}->>'catalogEntryId') = any(${sql.param([...input.keepCatalogEntryIds])}::text[])))`,
    );
  }
  await client.delete(toolPolicies).where(and(...conditions));
}

export async function syncConnectionIntentPoliciesForProfileEntries(
  client: ToolAccessMutationDb,
  companyId: string,
  profile: { profileKey: string; metadata: unknown },
  entries: ReadonlyArray<{ effect?: string | null; catalogEntryId?: string | null }>,
) {
  const intentScope = connectionIntentProfileScope(profile);
  if (!intentScope) return;
  const keepCatalogEntryIds = entries.flatMap((entry) =>
    (entry.effect ?? "include") === "include" && entry.catalogEntryId
      ? [entry.catalogEntryId]
      : [],
  );
  await deleteConnectionIntentPolicies(client, {
    companyId,
    connectionId: intentScope.connectionId,
    agentId: intentScope.agentId,
    keepCatalogEntryIds,
  });
}

export async function cleanupConnectionIntentPolicyAfterEntryDelete(
  client: ToolAccessMutationDb,
  profile: { profileKey: string; metadata: unknown } | undefined,
  deletedEntry: { companyId: string; profileId: string; effect: string; catalogEntryId: string | null },
) {
  const intentScope = profile ? connectionIntentProfileScope(profile) : null;
  if (!intentScope || deletedEntry.effect !== "include" || !deletedEntry.catalogEntryId) return;
  const [remainingInclude] = await client
    .select({ id: toolProfileEntries.id })
    .from(toolProfileEntries)
    .where(and(
      eq(toolProfileEntries.companyId, deletedEntry.companyId),
      eq(toolProfileEntries.profileId, deletedEntry.profileId),
      eq(toolProfileEntries.effect, "include"),
      eq(toolProfileEntries.catalogEntryId, deletedEntry.catalogEntryId),
    ))
    .limit(1);
  if (remainingInclude) return;
  await deleteConnectionIntentPolicies(client, {
    companyId: deletedEntry.companyId,
    connectionId: intentScope.connectionId,
    agentId: intentScope.agentId,
    catalogEntryIds: [deletedEntry.catalogEntryId],
  });
}

/**
 * Deletes connection_intent require_approval policies for a connection that no
 * longer have an active, agent-bound connection-intent profile including that
 * catalog entry. Issues no writes when no policies are orphaned.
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

  const activeAgentByProfileId = new Map<string, string>();
  for (const profile of activeProfiles) {
    const scope = connectionIntentProfileScope(profile);
    if (scope) activeAgentByProfileId.set(profile.id, scope.agentId);
  }

  const activeGrantKeys = new Set<string>();
  if (activeAgentByProfileId.size > 0) {
    const entries = await client
      .select({
        profileId: toolProfileEntries.profileId,
        catalogEntryId: toolProfileEntries.catalogEntryId,
      })
      .from(toolProfileEntries)
      .where(and(
        eq(toolProfileEntries.companyId, companyId),
        inArray(toolProfileEntries.profileId, [...activeAgentByProfileId.keys()]),
        eq(toolProfileEntries.effect, "include"),
      ));
    for (const entry of entries) {
      const agentId = activeAgentByProfileId.get(entry.profileId);
      if (agentId && entry.catalogEntryId) {
        activeGrantKeys.add(`${agentId}:${entry.catalogEntryId}`);
      }
    }
  }

  const orphanedIds = candidatePolicies
    .filter((policy) => {
      const config = asRecord(policy.config);
      const selectors = asRecord(policy.selectors);
      const agentId = typeof config?.agentId === "string" ? config.agentId : null;
      const catalogEntryId = typeof selectors?.catalogEntryId === "string" ? selectors.catalogEntryId : null;
      if (!agentId || !catalogEntryId) return false;
      return !activeGrantKeys.has(`${agentId}:${catalogEntryId}`);
    })
    .map((policy) => policy.id);

  if (orphanedIds.length > 0) {
    await client.delete(toolPolicies).where(and(
      eq(toolPolicies.companyId, companyId),
      inArray(toolPolicies.id, orphanedIds),
    ));
  }
}
