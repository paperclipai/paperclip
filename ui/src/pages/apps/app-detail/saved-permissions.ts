import type { Agent, ToolCatalogEntry, ToolPolicy, ToolProfileConfiguration, ToolRiskLevel } from "@paperclipai/shared";
import type { InstallState } from "@/lib/tool-installs";
import type { AccessDraft } from "./types";

export interface ActionExtraApprovalSummary {
  agentIds: string[];
  policyNames: string[];
  hasAgentGrant: boolean;
}

export interface FormattedActionExtraApproval {
  label: string;
  detail: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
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
 * `app_gallery_finish` toggles that still apply to catalog actions at runtime:
 * active `connection_intent` agent grants and custom/operator approval rules.
 * Orphaned `connection_intent` policies (whose profile is gone or no longer
 * includes the action) are excluded to match runtime evaluation.
 */
export function extraApprovalRulesByCatalogId(input: {
  connectionId: string;
  applicationId?: string | null;
  catalog: ReadonlyArray<Pick<ToolCatalogEntry, "id" | "toolName" | "riskLevel" | "applicationId">>;
  profiles: readonly ToolProfileConfiguration[];
  policies: readonly ToolPolicy[];
}): Map<string, ActionExtraApprovalSummary> {
  const result = new Map<string, ActionExtraApprovalSummary>();
  if (input.catalog.length === 0 || input.policies.length === 0) return result;

  const catalogById = new Map<string, Pick<ToolCatalogEntry, "id" | "toolName" | "riskLevel" | "applicationId">>();
  const catalogByToolName = new Map<string, Array<Pick<ToolCatalogEntry, "id" | "toolName" | "riskLevel" | "applicationId">>>();
  for (const entry of input.catalog) {
    catalogById.set(entry.id, entry);
    const group = catalogByToolName.get(entry.toolName) ?? [];
    group.push(entry);
    catalogByToolName.set(entry.toolName, group);
  }

  const activeIntentGrants = new Set<string>();
  for (const profile of activeConnectionIntentProfiles(input.profiles, input.connectionId)) {
    const agentId = profile.metadata!.agentId as string;
    for (const entry of profile.entries) {
      if (entry.effect === "include" && entry.catalogEntryId) {
        activeIntentGrants.add(`${agentId}:${entry.catalogEntryId}`);
      }
    }
  }

  const record = (catalogEntryId: string, update: { agentIds?: readonly string[]; policyName?: string; hasAgentGrant?: boolean }) => {
    let summary = result.get(catalogEntryId);
    if (!summary) {
      summary = { agentIds: [], policyNames: [], hasAgentGrant: false };
      result.set(catalogEntryId, summary);
    }
    if (update.agentIds) {
      for (const agentId of update.agentIds) {
        if (!summary.agentIds.includes(agentId)) summary.agentIds.push(agentId);
      }
    }
    if (update.policyName && !summary.policyNames.includes(update.policyName)) {
      summary.policyNames.push(update.policyName);
    }
    if (update.hasAgentGrant) summary.hasAgentGrant = true;
  };

  for (const policy of input.policies) {
    if (policy.policyType !== "require_approval" || policy.enabled === false) continue;
    const config = asRecord(policy.config);
    const source = config?.source;
    if (source === "app_gallery_finish") continue;

    const selectors = asRecord(policy.selectors);
    if (source === "connection_intent") {
      if (config?.connectionId !== input.connectionId || typeof config.agentId !== "string") continue;
      const catalogEntryId = typeof selectors?.catalogEntryId === "string" ? selectors.catalogEntryId : null;
      if (!catalogEntryId || !catalogById.has(catalogEntryId)) continue;
      if (!activeIntentGrants.has(`${config.agentId}:${catalogEntryId}`)) continue;
      record(catalogEntryId, { agentIds: [config.agentId], hasAgentGrant: true });
      continue;
    }

    const conditions = asRecord(policy.conditions);
    const actorCondition = asRecord(conditions?.actor);
    if (!matchesScalarConstraint(selectors, "actorType", "actorTypes", "agent")) continue;
    if (!matchesScalarConstraint(actorCondition, "actorType", "actorTypes", "agent")) continue;
    if (!matchesScalarConstraint(selectors, "connectionId", "connectionIds", input.connectionId)) continue;

    const riskCondition = asRecord(conditions?.risk);
    const selectedEntryIds = selectorValues(selectors, "catalogEntryId", "catalogEntryIds");
    const selectedToolNames = selectorValues(selectors, "toolName", "toolNames");

    let candidates: ReadonlyArray<Pick<ToolCatalogEntry, "id" | "toolName" | "riskLevel" | "applicationId">>;
    if (selectedEntryIds.length > 0) {
      candidates = selectedEntryIds.flatMap((id) => {
        const entry = catalogById.get(id);
        return entry ? [entry] : [];
      });
    } else if (selectedToolNames.length > 0) {
      const seen = new Set<string>();
      const matched: Array<Pick<ToolCatalogEntry, "id" | "toolName" | "riskLevel" | "applicationId">> = [];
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
      candidates = input.catalog;
    }

    const matchedEntries = candidates.filter((entry) => {
      const applicationId = entry.applicationId ?? input.applicationId ?? null;
      if (!matchesScalarConstraint(selectors, "applicationId", "applicationIds", applicationId)) return false;
      if (!matchesScalarConstraint(selectors, "catalogEntryId", "catalogEntryIds", entry.id)) return false;
      if (!matchesScalarConstraint(selectors, "toolName", "toolNames", entry.toolName)) return false;
      if (!matchesScalarConstraint(selectors, "riskLevel", "riskLevels", entry.riskLevel)) return false;
      if (!matchesRiskCondition(riskCondition, entry.riskLevel)) return false;
      return true;
    });
    if (matchedEntries.length === 0) continue;

    const scopedAgentIds = [...new Set([
      ...selectorValues(selectors, "agentId", "agentIds"),
      ...selectorValues(actorCondition, "agentId", "agentIds"),
    ])];

    for (const entry of matchedEntries) {
      if (scopedAgentIds.length > 0) {
        record(entry.id, { agentIds: scopedAgentIds });
      } else {
        record(entry.id, { policyName: policy.name });
      }
    }
  }

  return result;
}

export function formatActionExtraApproval(
  summary: ActionExtraApprovalSummary,
  agentsById: ReadonlyMap<string, Pick<Agent, "id" | "name">>,
): FormattedActionExtraApproval {
  const agentNames = summary.agentIds.map((id) => agentsById.get(id)?.name ?? "Agent");
  const hasKnownAgents = agentsById.size > 0;

  if (summary.policyNames.length > 0) {
    const policyDetail = summary.policyNames.length === 1
      ? `Policy "${summary.policyNames[0]}" requires approval before running this action.`
      : `${summary.policyNames.length} approval policies (${summary.policyNames.join(", ")}) require approval before running this action.`;
    if (summary.agentIds.length === 0) {
      return { label: "Ask first by policy", detail: policyDetail };
    }
    const agentPart = hasKnownAgents
      ? ` Additional agent approval rules also apply for ${agentNames.join(", ")}.`
      : ` Additional agent approval rules also apply for ${summary.agentIds.length} ${summary.agentIds.length === 1 ? "agent" : "agents"}.`;
    return { label: "Ask first by policy", detail: `${policyDetail}${agentPart}` };
  }

  if (!hasKnownAgents) {
    return {
      label: summary.agentIds.length === 1
        ? "Ask first for 1 agent"
        : `Ask first for ${summary.agentIds.length} agents`,
      detail: summary.hasAgentGrant
        ? "Additional agent access still requires approval for this action."
        : "An agent-scoped approval policy still requires approval for this action.",
    };
  }

  if (summary.agentIds.length === 1) {
    const name = agentNames[0]!;
    return {
      label: `Ask first: ${name}`,
      detail: summary.hasAgentGrant
        ? `${name} has an active Ask first grant below. Remove that grant to use the Allowed setting above.`
        : `An approval policy still requires approval for ${name}.`,
    };
  }

  return {
    label: `Ask first: ${summary.agentIds.length} agents`,
    detail: summary.hasAgentGrant
      ? `Ask first still applies for ${agentNames.join(", ")}. Remove their grants below to use the Allowed setting above.`
      : `Approval policies still require approval for ${agentNames.join(", ")}.`,
  };
}

const EMPTY_AGENTS = new Map<string, Pick<Agent, "id" | "name">>();

export function formattedExtraApprovalsByCatalogId(input: {
  connectionId: string;
  applicationId?: string | null;
  catalog: ReadonlyArray<Pick<ToolCatalogEntry, "id" | "toolName" | "riskLevel" | "applicationId">>;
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

/**
 * Who may use this connection, read back from the app profile's bindings.
 *
 * `finishApp` replaces a profile's whole binding set, so every save from this
 * page — including an action-permission toggle — has to restate this. The
 * Permissions tab exposes the bindings as Agent access, while installs remain
 * a separate "always loaded" choice. If the profile has no bindings yet, the
 * install state remains the safest legacy fallback.
 *
 * That fallback is the important part. It used to return "all agents" for an
 * unbound profile, which turned any unrelated save into a silent company-wide
 * grant from a control the reader could not see. Installs authorize their
 * targets, so mirroring the install state is both the truthful reading and the
 * one that agrees with what the tab displays.
 */
export function accessFrom(
  profile: ToolProfileConfiguration | undefined,
  install: InstallState,
): AccessDraft {
  const bindings = profile?.bindings ?? [];
  if (bindings.some((b) => b.targetType === "company")) {
    return { mode: "all", agentIds: new Set() };
  }
  const agentIds = new Set(bindings.filter((b) => b.targetType === "agent").map((b) => b.targetId));
  if (agentIds.size > 0) return { mode: "specific", agentIds };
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
