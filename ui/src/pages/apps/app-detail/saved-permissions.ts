import type { Agent, ToolCatalogEntry, ToolPolicy, ToolProfileConfiguration, ToolRiskLevel } from "@paperclipai/shared";
import type { InstallState } from "@/lib/tool-installs";
import type { AccessDraft } from "./types";

export interface ActionExtraApprovalSummary {
  grantAgentIds: string[];
  policyAgentIds: string[];
  policyNames: string[];
  agentPolicyNames: string[];
  allConditional: boolean;
}

export interface FormattedActionExtraApproval {
  label: string;
  detail: string;
}

const RUNTIME_DEPENDENT_SELECTOR_KEYS = [
  "projectId",
  "projectIds",
  "routineId",
  "routineIds",
  "issueId",
  "issueIds",
  "gatewayId",
  "gatewayIds",
  "gatewayPublicId",
  "gatewayPublicIds",
  "gatewayTokenId",
  "gatewayTokenIds",
  "clientSubjectType",
  "clientSubjectTypes",
  "clientName",
  "clientNames",
  "externalClient",
  "providerType",
  "providerTypes",
  "applicationKey",
  "applicationKeys",
] as const;

const RUNTIME_DEPENDENT_CONDITION_KEYS = [
  "arguments",
  "args",
  "context",
  "credentialScope",
  "trustBoundary",
  "timeWindow",
] as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function hasNonEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value as Record<string, unknown>).length > 0;
  return true;
}

function hasRuntimeDependentFilter(
  selectors: Record<string, unknown> | null,
  conditions: Record<string, unknown> | null,
): boolean {
  if (selectors && RUNTIME_DEPENDENT_SELECTOR_KEYS.some((key) => hasNonEmptyValue(selectors[key]))) {
    return true;
  }
  if (conditions && RUNTIME_DEPENDENT_CONDITION_KEYS.some((key) => hasNonEmptyValue(conditions[key]))) {
    return true;
  }
  return false;
}

function createdAtMillis(value: Date | string): number {
  return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

function stringList(value: unknown): string[] {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function selectorValues(record: Record<string, unknown> | null, singleKey: string, pluralKey: string): string[] {
  if (!record) return [];
  const single = typeof record[singleKey] === "string" && record[singleKey].trim() ? [record[singleKey].trim()] : [];
  const many = stringList(record[pluralKey]);
  return [...new Set([...single, ...many])];
}

function matchesScalarConstraint(
  record: Record<string, unknown> | null,
  singleKey: string,
  pluralKey: string,
  actual: string | null | undefined,
): boolean {
  if (!record) return true;
  const single = typeof record[singleKey] === "string" ? record[singleKey] : null;
  const many = stringList(record[pluralKey]);
  if (single && actual !== single) return false;
  if (many.length > 0 && (!actual || !many.includes(actual))) return false;
  return true;
}

function riskRank(value: ToolRiskLevel | string | null | undefined): number {
  if (value === "read" || value === "low") return 1;
  if (value === "write" || value === "medium") return 2;
  if (value === "destructive" || value === "high") return 3;
  if (value === "critical") return 4;
  return 0;
}

function matchesRiskCondition(risk: Record<string, unknown> | null, riskLevel: ToolRiskLevel | string | null | undefined): boolean {
  if (!risk) return true;
  const levels = stringList(risk.levels);
  if (levels.length > 0 && (!riskLevel || !levels.includes(riskLevel))) return false;
  if (typeof risk.max === "string" && riskRank(riskLevel) > riskRank(risk.max)) return false;
  if (typeof risk.isWrite === "boolean") {
    const isWrite = riskLevel === "write" || riskLevel === "destructive" || riskLevel === "medium" || riskLevel === "high" || riskLevel === "critical";
    if (isWrite !== risk.isWrite) return false;
  }
  if (typeof risk.isDestructive === "boolean") {
    const isDestructive = riskLevel === "destructive" || riskLevel === "high" || riskLevel === "critical";
    if (isDestructive !== risk.isDestructive) return false;
  }
  return true;
}

type CatalogEntryLike = Pick<ToolCatalogEntry, "id" | "toolName" | "riskLevel" | "applicationId">;

interface IndexedIntentProfile {
  defaultAction: string;
  includeConnection: boolean;
  excludeConnection: boolean;
  includeAppIds: Set<string>;
  excludeAppIds: Set<string>;
  includeCatalogIds: Set<string>;
  excludeCatalogIds: Set<string>;
  includeToolNames: Set<string>;
  excludeToolNames: Set<string>;
  includeRiskLevels: Set<string>;
  excludeRiskLevels: Set<string>;
}

function indexIntentProfile(profile: ToolProfileConfiguration, connectionId: string): IndexedIntentProfile {
  const indexed: IndexedIntentProfile = {
    defaultAction: profile.defaultAction,
    includeConnection: false,
    excludeConnection: false,
    includeAppIds: new Set(),
    excludeAppIds: new Set(),
    includeCatalogIds: new Set(),
    excludeCatalogIds: new Set(),
    includeToolNames: new Set(),
    excludeToolNames: new Set(),
    includeRiskLevels: new Set(),
    excludeRiskLevels: new Set(),
  };
  for (const entry of profile.entries) {
    const isUnconditionalExclude = entry.effect === "exclude"
      && (!entry.conditions || Object.keys(entry.conditions).length === 0);
    const isInclude = entry.effect === "include";
    if (!isInclude && !isUnconditionalExclude) continue;
    if (entry.selectorType === "connection") {
      if (entry.connectionId === connectionId) {
        if (isInclude) indexed.includeConnection = true;
        else indexed.excludeConnection = true;
      }
    } else if (entry.selectorType === "application" && entry.applicationId) {
      (isInclude ? indexed.includeAppIds : indexed.excludeAppIds).add(entry.applicationId);
    } else if (entry.selectorType === "catalog_entry" && entry.catalogEntryId) {
      (isInclude ? indexed.includeCatalogIds : indexed.excludeCatalogIds).add(entry.catalogEntryId);
    } else if (entry.selectorType === "tool_name" && entry.toolName) {
      (isInclude ? indexed.includeToolNames : indexed.excludeToolNames).add(entry.toolName);
    } else if (entry.selectorType === "risk_level" && entry.riskLevel) {
      (isInclude ? indexed.includeRiskLevels : indexed.excludeRiskLevels).add(entry.riskLevel);
    }
  }
  return indexed;
}

function indexedIntentProfileMayPermit(
  indexed: IndexedIntentProfile,
  catalogEntry: CatalogEntryLike,
  connectionApplicationId: string | null | undefined,
): boolean {
  const applicationId = connectionApplicationId ?? catalogEntry.applicationId ?? null;
  if (
    indexed.excludeConnection
    || (applicationId !== null && indexed.excludeAppIds.has(applicationId))
    || indexed.excludeCatalogIds.has(catalogEntry.id)
    || indexed.excludeToolNames.has(catalogEntry.toolName)
    || (catalogEntry.riskLevel != null && indexed.excludeRiskLevels.has(catalogEntry.riskLevel))
  ) {
    return false;
  }
  return indexed.defaultAction === "allow"
    || indexed.includeConnection
    || (applicationId !== null && indexed.includeAppIds.has(applicationId))
    || indexed.includeCatalogIds.has(catalogEntry.id)
    || indexed.includeToolNames.has(catalogEntry.toolName)
    || (catalogEntry.riskLevel != null && indexed.includeRiskLevels.has(catalogEntry.riskLevel));
}

function matchPolicyCatalogEntries(
  policy: ToolPolicy,
  connectionId: string,
  connectionApplicationId: string | null | undefined,
  catalog: readonly CatalogEntryLike[],
  catalogById: ReadonlyMap<string, CatalogEntryLike>,
  catalogByToolName: ReadonlyMap<string, readonly CatalogEntryLike[]>,
): CatalogEntryLike[] {
  const selectors = asRecord(policy.selectors);
  const conditions = asRecord(policy.conditions);
  const actorCondition = asRecord(conditions?.actor);
  if (!matchesScalarConstraint(selectors, "actorType", "actorTypes", "agent")) return [];
  if (!matchesScalarConstraint(actorCondition, "actorType", "actorTypes", "agent")) return [];
  if (!matchesScalarConstraint(selectors, "connectionId", "connectionIds", connectionId)) return [];

  const riskCondition = asRecord(conditions?.risk);
  const selectedEntryIds = selectorValues(selectors, "catalogEntryId", "catalogEntryIds");
  const selectedToolNames = selectorValues(selectors, "toolName", "toolNames");

  let candidates: readonly CatalogEntryLike[];
  if (selectedEntryIds.length > 0) {
    candidates = selectedEntryIds.flatMap((id) => {
      const entry = catalogById.get(id);
      return entry ? [entry] : [];
    });
  } else if (selectedToolNames.length > 0) {
    const seen = new Set<string>();
    const matched: CatalogEntryLike[] = [];
    for (const toolName of selectedToolNames) {
      for (const entry of catalogByToolName.get(toolName) ?? []) {
        if (!seen.has(entry.id)) {
          seen.add(entry.id);
          matched.push(entry);
        }
      }
    }
    candidates = matched;
  } else {
    candidates = catalog;
  }

  return candidates.filter((entry) => {
    const applicationId = connectionApplicationId ?? entry.applicationId ?? null;
    if (!matchesScalarConstraint(selectors, "applicationId", "applicationIds", applicationId)) return false;
    if (!matchesScalarConstraint(selectors, "catalogEntryId", "catalogEntryIds", entry.id)) return false;
    if (!matchesScalarConstraint(selectors, "toolName", "toolNames", entry.toolName)) return false;
    if (!matchesScalarConstraint(selectors, "riskLevel", "riskLevels", entry.riskLevel)) return false;
    if (!matchesRiskCondition(riskCondition, entry.riskLevel)) return false;
    return true;
  });
}

function policyScopedAgentIds(policy: ToolPolicy): string[] {
  const selectors = asRecord(policy.selectors);
  const actorCondition = asRecord(asRecord(policy.conditions)?.actor);
  return [...new Set([
    ...selectorValues(selectors, "agentId", "agentIds"),
    ...selectorValues(actorCondition, "agentId", "agentIds"),
  ])];
}

export function enabledCatalogIds(profile: ToolProfileConfiguration | undefined): Set<string> {
  const ids = new Set<string>();
  for (const entry of profile?.entries ?? []) {
    if (entry.effect === "include" && entry.catalogEntryId) ids.add(entry.catalogEntryId);
  }
  return ids;
}

export function askFirstCatalogIds(policies: ToolPolicy[], connectionId: string): Set<string> {
  const ids = new Set<string>();
  for (const policy of policies) {
    if (policy.policyType !== "require_approval" || policy.enabled === false) continue;
    const config = (policy.config ?? {}) as { source?: unknown; connectionId?: unknown; catalogEntryId?: unknown };
    if (config.source === "app_gallery_finish" && config.connectionId === connectionId && typeof config.catalogEntryId === "string") {
      ids.add(config.catalogEntryId);
    }
  }
  return ids;
}

export function activeConnectionIntentProfiles(
  profiles: readonly ToolProfileConfiguration[],
  connectionId: string,
): ToolProfileConfiguration[] {
  return profiles.filter((profile) => {
    const agentId = profile.metadata?.agentId;
    return profile.status === "active"
      && profile.metadata?.source === "connection_intent"
      && profile.metadata.connectionId === connectionId
      && typeof agentId === "string"
      && profile.profileKey === `connection-intent:${connectionId}:${agentId}`
      && profile.bindings.some((binding) => binding.targetType === "agent" && binding.targetId === agentId);
  });
}

/**
 * Active `require_approval` policies beyond the connection's own
 * `app_gallery_finish` toggles that can still apply to catalog actions at
 * runtime: active `connection_intent` agent grants and custom/operator approval
 * rules. Mirrors runtime policy ordering, earlier unconditional allow/block
 * precedence, and conditional rule detection, while excluding orphaned
 * `connection_intent` policies whose backing profile can no longer permit the
 * action.
 */
export function extraApprovalRulesByCatalogId(input: {
  connectionId: string;
  applicationId?: string | null;
  catalog: readonly CatalogEntryLike[];
  profiles: readonly ToolProfileConfiguration[];
  policies: readonly ToolPolicy[];
}): Map<string, ActionExtraApprovalSummary> {
  const result = new Map<string, ActionExtraApprovalSummary>();
  if (input.catalog.length === 0 || input.policies.length === 0) return result;

  const catalogById = new Map<string, CatalogEntryLike>();
  const catalogByToolName = new Map<string, CatalogEntryLike[]>();
  for (const entry of input.catalog) {
    catalogById.set(entry.id, entry);
    const group = catalogByToolName.get(entry.toolName) ?? [];
    group.push(entry);
    catalogByToolName.set(entry.toolName, group);
  }

  const activeIntentProfileByAgentId = new Map<string, IndexedIntentProfile>();
  for (const profile of activeConnectionIntentProfiles(input.profiles, input.connectionId)) {
    activeIntentProfileByAgentId.set(
      profile.metadata!.agentId as string,
      indexIntentProfile(profile, input.connectionId),
    );
  }

  const orderedEnabledPolicies = input.policies
    .filter((policy) => policy.enabled !== false)
    .sort((left, right) => left.priority - right.priority || createdAtMillis(left.createdAt) - createdAtMillis(right.createdAt));

  // Runtime checks explicit blocks even when a lower-priority-number
  // connection_intent require_approval appears earlier.
  const unconditionalBlockedAll = new Set<string>();
  const unconditionalBlockedAgentsByEntry = new Map<string, Set<string>>();
  for (const policy of orderedEnabledPolicies) {
    if (policy.policyType !== "block") continue;
    if (hasRuntimeDependentFilter(asRecord(policy.selectors), asRecord(policy.conditions))) continue;
    const matched = matchPolicyCatalogEntries(
      policy,
      input.connectionId,
      input.applicationId,
      input.catalog,
      catalogById,
      catalogByToolName,
    );
    if (matched.length === 0) continue;
    const scopedAgents = policyScopedAgentIds(policy);
    for (const entry of matched) {
      if (scopedAgents.length === 0) {
        unconditionalBlockedAll.add(entry.id);
      } else {
        let blocked = unconditionalBlockedAgentsByEntry.get(entry.id);
        if (!blocked) {
          blocked = new Set();
          unconditionalBlockedAgentsByEntry.set(entry.id, blocked);
        }
        for (const agentId of scopedAgents) blocked.add(agentId);
      }
    }
  }

  const resolvedAllAgents = new Set<string>();
  const resolvedAgentsByEntry = new Map<string, Set<string>>();
  const markAgentResolved = (entryId: string, agentId: string) => {
    let set = resolvedAgentsByEntry.get(entryId);
    if (!set) {
      set = new Set();
      resolvedAgentsByEntry.set(entryId, set);
    }
    set.add(agentId);
  };

  const record = (
    catalogEntryId: string,
    update: {
      grantAgentId?: string;
      policyAgentIds?: readonly string[];
      policyName?: string;
      agentPolicyName?: string;
      conditional: boolean;
    },
  ) => {
    let summary = result.get(catalogEntryId);
    if (!summary) {
      summary = {
        grantAgentIds: [],
        policyAgentIds: [],
        policyNames: [],
        agentPolicyNames: [],
        allConditional: true,
      };
      result.set(catalogEntryId, summary);
    }
    if (update.grantAgentId && !summary.grantAgentIds.includes(update.grantAgentId)) {
      summary.grantAgentIds.push(update.grantAgentId);
    }
    if (update.policyAgentIds) {
      for (const agentId of update.policyAgentIds) {
        if (!summary.policyAgentIds.includes(agentId)) summary.policyAgentIds.push(agentId);
      }
    }
    if (update.policyName && !summary.policyNames.includes(update.policyName)) {
      summary.policyNames.push(update.policyName);
    }
    if (update.agentPolicyName && !summary.agentPolicyNames.includes(update.agentPolicyName)) {
      summary.agentPolicyNames.push(update.agentPolicyName);
    }
    if (!update.conditional) summary.allConditional = false;
  };

  for (const policy of orderedEnabledPolicies) {
    const selectors = asRecord(policy.selectors);
    const conditions = asRecord(policy.conditions);

    if (policy.policyType === "allow" || policy.policyType === "block") {
      if (hasRuntimeDependentFilter(selectors, conditions)) continue;
      const matched = matchPolicyCatalogEntries(
        policy,
        input.connectionId,
        input.applicationId,
        input.catalog,
        catalogById,
        catalogByToolName,
      );
      if (matched.length === 0) continue;
      const scopedAgents = policyScopedAgentIds(policy);
      for (const entry of matched) {
        if (scopedAgents.length === 0) {
          resolvedAllAgents.add(entry.id);
        } else {
          for (const agentId of scopedAgents) markAgentResolved(entry.id, agentId);
        }
      }
      continue;
    }

    if (policy.policyType !== "require_approval") continue;
    const config = asRecord(policy.config);
    const source = config?.source;
    if (source === "app_gallery_finish") continue;

    if (source === "connection_intent") {
      if (config?.connectionId !== input.connectionId || typeof config.agentId !== "string") continue;
      const catalogEntryId = typeof selectors?.catalogEntryId === "string" ? selectors.catalogEntryId : null;
      if (!catalogEntryId) continue;
      const catalogEntry = catalogById.get(catalogEntryId);
      if (!catalogEntry) continue;
      if (resolvedAllAgents.has(catalogEntryId) || unconditionalBlockedAll.has(catalogEntryId)) continue;
      if (
        resolvedAgentsByEntry.get(catalogEntryId)?.has(config.agentId)
        || unconditionalBlockedAgentsByEntry.get(catalogEntryId)?.has(config.agentId)
      ) {
        continue;
      }
      const intentProfile = activeIntentProfileByAgentId.get(config.agentId);
      if (!intentProfile) continue;
      if (!indexedIntentProfileMayPermit(intentProfile, catalogEntry, input.applicationId)) {
        continue;
      }
      record(catalogEntryId, { grantAgentId: config.agentId, conditional: false });
      continue;
    }

    const matchedEntries = matchPolicyCatalogEntries(
      policy,
      input.connectionId,
      input.applicationId,
      input.catalog,
      catalogById,
      catalogByToolName,
    );
    if (matchedEntries.length === 0) continue;

    const conditional = hasRuntimeDependentFilter(selectors, conditions);
    const scopedAgentIds = policyScopedAgentIds(policy);

    for (const entry of matchedEntries) {
      if (resolvedAllAgents.has(entry.id)) continue;
      if (scopedAgentIds.length > 0) {
        const resolvedForEntry = resolvedAgentsByEntry.get(entry.id);
        const remainingAgents = resolvedForEntry
          ? scopedAgentIds.filter((agentId) => !resolvedForEntry.has(agentId))
          : scopedAgentIds;
        if (remainingAgents.length === 0) continue;
        record(entry.id, {
          policyAgentIds: remainingAgents,
          agentPolicyName: policy.name,
          conditional,
        });
      } else {
        record(entry.id, { policyName: policy.name, conditional });
      }
    }
  }

  return result;
}

function describePolicyList(names: readonly string[], conditional: boolean, target?: string): string {
  const whenSuffix = conditional ? " when its conditions match" : "";
  const forTarget = target ? ` for ${target}` : " before running this action";
  if (names.length === 1) {
    return `Policy "${names[0]}" requires approval${forTarget}${whenSuffix}.`;
  }
  const pluralWhen = conditional ? " when their conditions match" : "";
  return `${names.length} approval policies (${names.join(", ")}) require approval${forTarget}${pluralWhen}.`;
}

export function formatActionExtraApproval(
  summary: ActionExtraApprovalSummary,
  agentsById: ReadonlyMap<string, Pick<Agent, "id" | "name">>,
): FormattedActionExtraApproval {
  const allAgentIds = [...new Set([...summary.grantAgentIds, ...summary.policyAgentIds])];
  const agentNames = allAgentIds.map((id) => agentsById.get(id)?.name ?? "Agent");
  const hasKnownAgents = agentsById.size > 0;

  if (summary.policyNames.length > 0) {
    const label = summary.allConditional ? "Ask first (conditional)" : "Ask first by policy";
    const policyDetail = describePolicyList(summary.policyNames, summary.allConditional);
    if (allAgentIds.length === 0) {
      return { label, detail: policyDetail };
    }
    const agentPart = hasKnownAgents
      ? ` Additional agent approval rules also apply for ${agentNames.join(", ")}.`
      : ` Additional agent approval rules also apply for ${allAgentIds.length} ${allAgentIds.length === 1 ? "agent" : "agents"}.`;
    return { label, detail: `${policyDetail}${agentPart}` };
  }

  const onlyIntentGrants = summary.grantAgentIds.length > 0 && summary.agentPolicyNames.length === 0;
  if (onlyIntentGrants) {
    if (!hasKnownAgents) {
      return {
        label: allAgentIds.length === 1 ? "Ask first for 1 agent" : `Ask first for ${allAgentIds.length} agents`,
        detail: "Additional agent access still requires approval for this action.",
      };
    }
    if (allAgentIds.length === 1) {
      const name = agentNames[0]!;
      return {
        label: `Ask first: ${name}`,
        detail: `${name} has an active Ask first grant below. Remove that grant to use the Allowed setting above.`,
      };
    }
    return {
      label: `Ask first: ${allAgentIds.length} agents`,
      detail: `Ask first still applies for ${agentNames.join(", ")}. Remove their grants below to use the Allowed setting above.`,
    };
  }

  const prefix = summary.allConditional ? "Ask first (conditional)" : "Ask first";
  const label = !hasKnownAgents
    ? `${prefix} for ${allAgentIds.length} ${allAgentIds.length === 1 ? "agent" : "agents"}`
    : allAgentIds.length === 1
      ? `${prefix}: ${agentNames[0]!}`
      : `${prefix}: ${allAgentIds.length} agents`;

  const policyTarget = hasKnownAgents
    ? summary.policyAgentIds.map((id) => agentsById.get(id)?.name ?? "Agent").join(", ")
    : `${summary.policyAgentIds.length} ${summary.policyAgentIds.length === 1 ? "agent" : "agents"}`;
  const policySentence = describePolicyList(summary.agentPolicyNames, summary.allConditional, policyTarget);

  if (summary.grantAgentIds.length > 0) {
    const grantTarget = hasKnownAgents
      ? summary.grantAgentIds.map((id) => agentsById.get(id)?.name ?? "Agent").join(", ")
      : `${summary.grantAgentIds.length} ${summary.grantAgentIds.length === 1 ? "agent" : "agents"}`;
    return {
      label,
      detail: `Active Ask first grants below apply for ${grantTarget}, and ${policySentence[0]!.toLowerCase()}${policySentence.slice(1)}`,
    };
  }

  return { label, detail: policySentence };
}

const EMPTY_AGENTS = new Map<string, Pick<Agent, "id" | "name">>();

export function formattedExtraApprovalsByCatalogId(input: {
  connectionId: string;
  applicationId?: string | null;
  catalog: readonly CatalogEntryLike[];
  profiles: readonly ToolProfileConfiguration[];
  policies: readonly ToolPolicy[];
  agents?: ReadonlyArray<Pick<Agent, "id" | "name">>;
}): Map<string, FormattedActionExtraApproval> {
  const raw = extraApprovalRulesByCatalogId(input);
  const formatted = new Map<string, FormattedActionExtraApproval>();
  if (raw.size === 0) return formatted;
  const agentsById = input.agents ? new Map(input.agents.map((agent) => [agent.id, agent])) : EMPTY_AGENTS;
  for (const [catalogEntryId, summary] of raw) {
    formatted.set(catalogEntryId, formatActionExtraApproval(summary, agentsById));
  }
  return formatted;
}

export function connectionRequiresInstall(
  connection: { transport?: string | null; config?: Record<string, unknown> | null } | undefined,
  install: InstallState,
): boolean {
  const config = asRecord(connection?.config);
  return connection?.transport === "plugin"
    || install.onAll
    || install.agentIds.size > 0
    || config?.agentAccessConfigured === true
    || config?.mcpAgentAccessConfigured === true;
}

/**
 * Who may use this connection, read back from the app profile's bindings.
 *
 * `finishApp` replaces a profile's whole binding set, so every save from this
 * page — including an action-permission toggle — has to restate this. The
 * Permissions tab exposes the bindings as Agent access, while installs remain
 * a separate "always loaded" choice. If the profile has no bindings yet, the
 * install state remains the safest legacy fallback.
 *
 * When `requiresInstall` is true (mirroring the server's connection access
 * boundary), runtime denies any agent that is not installed even if a stale
 * profile binding still exists. Intersecting with the install state keeps the
 * displayed access — and any subsequent action save — truthful to runtime.
 */
export function accessFrom(
  profile: ToolProfileConfiguration | undefined,
  install: InstallState,
  options?: { requiresInstall?: boolean },
): AccessDraft {
  const bindings = profile?.bindings ?? [];
  const requiresInstall = options?.requiresInstall === true;
  if (bindings.some((b) => b.targetType === "company")) {
    if (!requiresInstall || install.onAll) {
      return { mode: "all", agentIds: new Set() };
    }
    return { mode: "specific", agentIds: new Set(install.agentIds) };
  }
  const agentIds = new Set(bindings.filter((b) => b.targetType === "agent").map((b) => b.targetId));
  if (agentIds.size > 0) {
    if (!requiresInstall || install.onAll) {
      return { mode: "specific", agentIds };
    }
    return {
      mode: "specific",
      agentIds: new Set([...agentIds].filter((agentId) => install.agentIds.has(agentId))),
    };
  }
  return install.onAll
    ? { mode: "all", agentIds: new Set() }
    : { mode: "specific", agentIds: new Set(install.agentIds) };
}

export function accessIncludingInstalls(next: AccessDraft, install: InstallState): AccessDraft {
  if (install.onAll || next.mode === "all") {
    return { mode: "all", agentIds: new Set() };
  }
  return {
    mode: "specific",
    agentIds: new Set([...next.agentIds, ...install.agentIds]),
  };
}
