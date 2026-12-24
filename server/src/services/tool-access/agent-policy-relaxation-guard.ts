import { and, eq, inArray, sql } from "drizzle-orm";
import { toolCatalogEntries, toolPolicies, type Db } from "@paperclipai/db";
import { forbidden } from "../../errors.js";
import type { ConnectionManagementContext } from "../connection-management.js";

const RESTRICTIVE_POLICY_TYPES = new Set(["block", "require_approval", "rate_limit"]);

type GuardDb = Pick<Db, "select">;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringList(value: unknown): string[] | null {
  if (typeof value === "string" && value.trim()) return [value.trim()];
  if (Array.isArray(value)) {
    const items = value
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim());
    return items.length > 0 ? items : null;
  }
  return null;
}

function selectorValues(
  selectors: Record<string, unknown>,
  singularKey: string,
  pluralKey?: string,
): string[] | null {
  const single = stringList(selectors[singularKey]);
  const plural = pluralKey ? stringList(selectors[pluralKey]) : null;
  if (!single && !plural) return null;
  return [...new Set([...(single ?? []), ...(plural ?? [])])];
}

/**
 * Returns false only when two policy selectors are provably disjoint on a
 * shared concrete dimension; otherwise returns true (fail-closed).
 */
export function policySelectorsMayOverlap(
  left: Record<string, unknown> | null | undefined,
  right: Record<string, unknown> | null | undefined,
): boolean {
  const a = asRecord(left);
  const b = asRecord(right);
  const dimensions: Array<[string, string?]> = [
    ["agentId", "agentIds"],
    ["connectionId", "connectionIds"],
    ["applicationId", "applicationIds"],
    ["catalogEntryId", "catalogEntryIds"],
    ["toolName", "toolNames"],
    ["riskLevel", "riskLevels"],
    ["issueId"],
    ["projectId"],
    ["routineId"],
  ];
  for (const [singular, plural] of dimensions) {
    const aVals = selectorValues(a, singular, plural);
    const bVals = selectorValues(b, singular, plural);
    if (aVals && bVals && !aVals.some((value) => bVals.includes(value))) {
      return false;
    }
  }
  return true;
}

export function isRestrictiveToolPolicyType(policyType: string): boolean {
  return RESTRICTIVE_POLICY_TYPES.has(policyType);
}

export function isAgentToolPolicyCaller(
  managementContext?: ConnectionManagementContext,
  actor?: { agentId?: string | null; userId?: string | null } | null,
): boolean {
  if (managementContext) return managementContext.actor.type === "agent";
  return Boolean(actor?.agentId);
}

export function assertAgentCannotMutateRestrictivePolicy(
  policyType: string,
  managementContext?: ConnectionManagementContext,
  actor?: { agentId?: string | null; userId?: string | null } | null,
): void {
  if (!isAgentToolPolicyCaller(managementContext, actor)) return;
  if (!isRestrictiveToolPolicyType(policyType)) return;
  throw forbidden(
    "Agents cannot modify or remove restrictive tool policies; a board user must make this change.",
  );
}

export async function assertAgentAllowPolicyDoesNotPrecedeRestrictivePolicies(
  db: GuardDb,
  input: {
    companyId: string;
    policyType: string;
    enabled: boolean;
    priority: number;
    selectors: Record<string, unknown> | null | undefined;
    excludePolicyId?: string;
    managementContext?: ConnectionManagementContext;
    actor?: { agentId?: string | null; userId?: string | null } | null;
  },
): Promise<void> {
  if (!isAgentToolPolicyCaller(input.managementContext, input.actor)) return;
  if (input.policyType !== "allow" || !input.enabled) return;

  const restrictiveRows = await db
    .select({
      id: toolPolicies.id,
      priority: toolPolicies.priority,
      selectors: toolPolicies.selectors,
    })
    .from(toolPolicies)
    .where(
      and(
        eq(toolPolicies.companyId, input.companyId),
        eq(toolPolicies.enabled, true),
        inArray(toolPolicies.policyType, ["block", "require_approval", "rate_limit"]),
      ),
    );

  for (const row of restrictiveRows) {
    if (input.excludePolicyId && row.id === input.excludePolicyId) continue;
    if (
      input.priority <= row.priority &&
      policySelectorsMayOverlap(input.selectors, asRecord(row.selectors))
    ) {
      throw forbidden(
        "Agents cannot create or prioritize allow policies ahead of restrictive tool policies; a board user must make this change.",
      );
    }
  }
}

export function assertAgentReorderDoesNotRelaxRestrictivePolicies(
  orderedPolicies: Array<{
    id: string;
    policyType: string;
    enabled: boolean;
    selectors: Record<string, unknown> | null;
  }>,
  managementContext?: ConnectionManagementContext,
): void {
  if (!isAgentToolPolicyCaller(managementContext)) return;
  for (let i = 0; i < orderedPolicies.length; i += 1) {
    const allow = orderedPolicies[i]!;
    if (allow.policyType !== "allow" || !allow.enabled) continue;
    for (let j = i + 1; j < orderedPolicies.length; j += 1) {
      const restrictive = orderedPolicies[j]!;
      if (!restrictive.enabled || !isRestrictiveToolPolicyType(restrictive.policyType)) continue;
      if (policySelectorsMayOverlap(allow.selectors, restrictive.selectors)) {
        throw forbidden(
          "Agents cannot reorder allow policies ahead of restrictive tool policies; a board user must make this change.",
        );
      }
    }
  }
}

export async function assertAgentFinishDoesNotRelaxPolicies(
  tx: GuardDb,
  input: {
    companyId: string;
    connectionId: string;
    connectionActive: boolean;
    hasExistingProfile: boolean;
    preserveExistingAccess: boolean;
    requestedEnabledCatalogEntryIds: readonly string[];
    requestedAskFirstCatalogEntryIds: readonly string[];
    priorEntries: ReadonlyArray<{
      selectorType: string;
      effect: string;
      catalogEntryId: string | null;
    }>;
  },
): Promise<void> {
  if (!input.preserveExistingAccess) {
    const activeAskFirstPolicies = await tx
      .select({
        id: toolPolicies.id,
        config: toolPolicies.config,
      })
      .from(toolPolicies)
      .where(
        and(
          eq(toolPolicies.companyId, input.companyId),
          eq(toolPolicies.policyType, "require_approval"),
          eq(toolPolicies.enabled, true),
          sql`${toolPolicies.config}->>'source' in ('app_gallery_finish', 'connection_intent')`,
          sql`${toolPolicies.config}->>'connectionId' = ${input.connectionId}`,
        ),
      );
    const requestedAskFirstSet = new Set(input.requestedAskFirstCatalogEntryIds);
    const missingAskFirstEntryIds = [
      ...new Set(
        activeAskFirstPolicies
          .map((policy) => asRecord(policy.config).catalogEntryId)
          .filter(
            (entryId): entryId is string =>
              typeof entryId === "string" && !requestedAskFirstSet.has(entryId),
          ),
      ),
    ];
    if (missingAskFirstEntryIds.length > 0) {
      const offeredRows = await tx
        .select({
          id: toolCatalogEntries.id,
          status: toolCatalogEntries.status,
          quarantineReason: toolCatalogEntries.quarantineReason,
        })
        .from(toolCatalogEntries)
        .where(
          and(
            eq(toolCatalogEntries.companyId, input.companyId),
            eq(toolCatalogEntries.connectionId, input.connectionId),
            inArray(toolCatalogEntries.id, missingAskFirstEntryIds),
          ),
        );
      const stillOffered = offeredRows.some(
        (entry) =>
          entry.status !== "removed" &&
          entry.status !== "disabled" &&
          !(entry.status === "quarantined" && entry.quarantineReason === "removed_by_provider"),
      );
      if (stillOffered) {
        throw forbidden(
          "Agents cannot relax or remove ask-first approval policies; a board user must make this change.",
        );
      }
    }
  }

  if (input.hasExistingProfile && input.connectionActive) {
    const hasBroadInclude = input.priorEntries.some(
      (entry) =>
        entry.effect === "include" &&
        (entry.selectorType === "connection" || entry.selectorType === "application"),
    );
    if (!hasBroadInclude) {
      const priorIncludedIds = new Set(
        input.priorEntries
          .filter((entry) => entry.effect === "include" && typeof entry.catalogEntryId === "string")
          .map((entry) => entry.catalogEntryId!),
      );
      const newlyEnabledOffAction = input.requestedEnabledCatalogEntryIds.some(
        (entryId) => !priorIncludedIds.has(entryId),
      );
      if (newlyEnabledOffAction) {
        throw forbidden(
          "Agents cannot enable previously disabled actions on an active connection; a board user must make this change.",
        );
      }
    }
  }
}
