import type { Agent, AiConnectionList } from "@paperclipai/shared";
import { getAdapterLabel } from "@/adapters/adapter-display-registry";
import { findManagedAiHarnessForAgent } from "@/components/ai-connections/managed-harness";
import type { CompanyUserDirectoryEntry } from "@/api/access";
import { resolveAgentCreatorProfile } from "./agent-creator";
import { buildCompanyUserProfileMap } from "./company-members";
import { pendingAgentSetupDisplayAdapter } from "./agent-setup-choice";
import { agentConnection, agentDefaultModel, bulkAgentHarness } from "./bulk-agent-settings";

export const agentRosterFilterFields = ["model", "status", "harness", "connection", "createdBy"] as const;
export type AgentRosterFilterField = (typeof agentRosterFilterFields)[number];
export type AgentRosterFilters = Record<AgentRosterFilterField, string[]>;
export type AgentRosterOption = {
  value: string;
  label: string;
  avatarUrl?: string | null;
  searchText?: string;
  isFormerMember?: boolean;
  aliasValues?: string[];
};
export const emptyAgentRosterFilters: AgentRosterFilters = {
  model: [],
  status: [],
  harness: [],
  connection: [],
  createdBy: [],
};

export function toggleAgentRosterFilterValue(values: readonly string[], value: string): string[] {
  return values.includes(value)
    ? values.filter((entry) => entry !== value)
    : [...values, value];
}

export function countActiveAgentRosterFilters(filters: AgentRosterFilters): number {
  return agentRosterFilterFields.reduce((count, field) => count + filters[field].length, 0);
}

export function searchAgentRosterFilterOptions(
  options: readonly AgentRosterOption[],
  query: string,
): AgentRosterOption[] {
  const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...options];
  return options.filter((option) => {
    const haystack = `${option.label} ${option.searchText ?? ""}`.toLocaleLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}

/** Use the same metadata for filter choices and roster cells. Index account and user names once. */
export function buildAgentRosterIndex(
  agents: readonly Agent[],
  accounts?: AiConnectionList,
  users?: readonly CompanyUserDirectoryEntry[],
) {
  const connectionNames = new Map<string, string>();
  const connectionsById = new Map<string, NonNullable<AiConnectionList["connections"]>[number]>();
  for (const c of accounts?.connections ?? []) {
    const connId = c.id;
    connectionNames.set(JSON.stringify([connId, c.grantId]), c.name);
    connectionsById.set(connId, c);
  }
  const poolNames = new Map(accounts?.pools?.map(pool => [pool.id, pool.name]));
  const directoryLoaded = users !== undefined;
  const userProfiles = users ? buildCompanyUserProfileMap([...users]) : undefined;
  const userSearchText = new Map<string, string>();
  for (const entry of users ?? []) {
    const searchText = [entry.user?.name, entry.user?.email].filter(Boolean).join(" ");
    if (searchText) userSearchText.set(entry.principalId, searchText);
  }

  const byAgentId = new Map<string, Record<AgentRosterFilterField, AgentRosterOption>>();
  const choices = Object.fromEntries(agentRosterFilterFields.map(field => [field, new Map<string, AgentRosterOption>()])) as Record<AgentRosterFilterField, Map<string, AgentRosterOption>>;
  const formerCreatorAliases = new Set<string>();

  for (const agent of agents) {
    if (["terminated", "pending_approval"].includes(agent.status)) continue;
    const pending = pendingAgentSetupDisplayAdapter(agent);
    const harness = pending ?? bulkAgentHarness(agent);
    const model = agentDefaultModel(agent);
    const binding = agentConnection(agent);
    const managedHarness = !pending
      ? findManagedAiHarnessForAgent({
          harnessType: harness,
          aiConnection: binding,
          connectionsById,
          pluginProviders: accounts?.pluginProviders,
        })
      : null;
    let connection: AgentRosterOption;
    if (pending) connection = { value: "unconfigured", label: "Not configured" };
    else if (managedHarness) connection = { value: `managed:${managedHarness.pluginKey}`, label: "Managed" };
    else if (["http", "process"].includes(agent.adapterType)) connection = { value: "external", label: "Managed externally" };
    else if (!binding) connection = { value: "local", label: "Local credentials" };
    else if (binding.mode === "responsible_user") connection = { value: "responsible_user", label: "Responsible user's default" };
    else if (binding.mode === "router") connection = { value: `pool:${binding.connectionId}`, label: poolNames.get(binding.connectionId) ?? "Connection pool" };
    else connection = { value: `connection:${binding.connectionId}`, label: connectionNames.get(JSON.stringify([binding.connectionId, binding.grantId])) ?? "Assigned connection" };

    let createdBy: AgentRosterOption;
    if (!agent.createdByUserId) {
      createdBy = { value: "unknown", label: "Unknown", avatarUrl: null };
    } else {
      const creatorProfile = resolveAgentCreatorProfile(agent.createdByUserId, userProfiles, directoryLoaded);
      if (creatorProfile?.isFormerMember) {
        formerCreatorAliases.add(`user:${agent.createdByUserId}`);
        createdBy = { value: "former", label: creatorProfile.label, avatarUrl: null, isFormerMember: true };
      } else if (creatorProfile) {
        createdBy = {
          value: `user:${agent.createdByUserId}`,
          label: creatorProfile.label,
          avatarUrl: creatorProfile.avatarUrl,
          searchText: userSearchText.get(agent.createdByUserId),
        };
      } else {
        createdBy = {
          value: `user:${agent.createdByUserId}`,
          label: agent.createdByUserId.slice(0, 8),
          avatarUrl: null,
        };
      }
    }

    const values: Record<AgentRosterFilterField, AgentRosterOption> = {
      harness: managedHarness
        ? { value: managedHarness.choiceId, label: managedHarness.label }
        : { value: harness, label: getAdapterLabel(harness) },
      model: pending ? { value: "unconfigured", label: "Not available yet" }
        : managedHarness?.hideModelSelector ? { value: "managed", label: "Managed" }
        : model ? { value: `model:${model}`, label: model } : { value: "default", label: "Harness default" },
      status: { value: agent.status, label: agent.status.charAt(0).toUpperCase() + agent.status.slice(1) },
      connection,
      createdBy,
    };
    byAgentId.set(agent.id, values);
    for (const field of agentRosterFilterFields) {
      values[field] = choices[field].get(values[field].value) ?? values[field];
      choices[field].set(values[field].value, values[field]);
    }
  }
  const formerOption = choices.createdBy.get("former");
  if (formerOption && formerCreatorAliases.size > 0) {
    formerOption.aliasValues = [...formerCreatorAliases];
  }
  const options = Object.fromEntries(agentRosterFilterFields.map(field => [field,
    [...choices[field].values()].sort((a, b) => a.label.localeCompare(b.label) || a.value.localeCompare(b.value)),
  ])) as Record<AgentRosterFilterField, AgentRosterOption[]>;
  // Names can be equal or unavailable. Keep distinct saved connections selectable
  // without exposing their internal IDs. Roster cells use the same suffixes.
  const labelCounts = new Map<string, number>();
  for (const option of options.connection) labelCounts.set(option.label, (labelCounts.get(option.label) ?? 0) + 1);
  const occurrences = new Map<string, number>();
  for (const option of options.connection) {
    const label = option.label;
    if (labelCounts.get(label)! < 2) continue;
    const occurrence = (occurrences.get(label) ?? 0) + 1;
    occurrences.set(label, occurrence);
    option.label = `${label} (${occurrence})`;
  }
  return { byAgentId, options };
}

/**
 * Map any previously selected raw option aliases (such as `user:<id>` selected
 * while the user directory was loading) to their canonical grouped option value
 * (such as `former`) once the directory resolves, deduplicating while keeping order.
 */
export function normalizeAgentRosterFilters(
  filters: AgentRosterFilters,
  options: Record<AgentRosterFilterField, AgentRosterOption[]>,
): AgentRosterFilters {
  let changed = false;
  const next = { ...filters };
  for (const field of agentRosterFilterFields) {
    const selected = filters[field];
    if (selected.length === 0) continue;
    const aliasMap = new Map<string, string>();
    for (const option of options[field]) {
      if (!option.aliasValues?.length) continue;
      for (const alias of option.aliasValues) {
        aliasMap.set(alias, option.value);
      }
    }
    if (aliasMap.size === 0) continue;
    const normalized: string[] = [];
    const seen = new Set<string>();
    let fieldChanged = false;
    for (const value of selected) {
      const canonical = aliasMap.get(value) ?? value;
      if (canonical !== value) fieldChanged = true;
      if (seen.has(canonical)) {
        fieldChanged = true;
        continue;
      }
      seen.add(canonical);
      normalized.push(canonical);
    }
    if (fieldChanged) {
      changed = true;
      next[field] = normalized;
    }
  }
  return changed ? next : filters;
}

export function matchesAgentRosterFilters(
  values: Record<AgentRosterFilterField, AgentRosterOption> | undefined,
  filters: AgentRosterFilters,
) {
  return agentRosterFilterFields.every(
    field =>
      filters[field].length === 0 ||
      (values !== undefined &&
        (filters[field].includes(values[field].value) ||
          (values[field].aliasValues?.some(alias => filters[field].includes(alias)) ?? false))),
  );
}
