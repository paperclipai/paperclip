import { useMemo } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Agent } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { companyEnvironmentsQuery } from "@/lib/company-environments-query";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { queryViewKind } from "@/components/QueryView";
import {
  AGENT_DETAIL_STALE_TIME_MS,
  agentDetailQueryKey,
  fetchAgentDetailWithAliases,
} from "@/lib/agent-detail-query";
import { queryKeys } from "@/lib/queryKeys";
import type { ResolvedPluginSlot } from "./slots";

const EMPTY_AGENT_IDS: readonly string[] = [];

/**
 * Resolve agents from the already-cached company roster first, falling back to
 * per-agent `GET /agents/:id` only for agents absent from the roster (such as
 * terminated historical agents) once any in-flight roster read settles.
 */
export function useRosterOrDetailAgents(
  agentIds: readonly string[],
  companyId: string | null | undefined,
  enabled: boolean,
): { agentsById: Map<string, Agent>; isPending: boolean } {
  const queryClient = useQueryClient();
  const rosterKey = queryKeys.agents.list(companyId ?? "pending");
  const roster = useQuery<Agent[]>({
    queryKey: rosterKey,
    queryFn: () => agentsApi.list(companyId!),
    enabled: false,
  });
  const rosterData = queryViewKind(roster) !== "error" ? roster.data : undefined;
  const rosterAgentsById = useMemo(() => {
    const map = new Map<string, Agent>();
    if (!companyId || !Array.isArray(rosterData)) return map;
    for (const item of rosterData) {
      if (item.companyId === companyId) map.set(item.id, item);
    }
    return map;
  }, [companyId, rosterData]);

  const rosterState = enabled && companyId ? queryClient.getQueryState<Agent[]>(rosterKey) : undefined;
  const rosterInFlight = roster.fetchStatus === "fetching";
  const detailQueries = useQueries({
    queries: agentIds.map((id) => {
      const detailKey = agentDetailQueryKey(id, companyId);
      const detailState = enabled ? queryClient.getQueryState<Agent>(detailKey) : undefined;
      const hasUsableCachedDetail = Boolean(
        detailState && detailState.data !== undefined && !detailState.isInvalidated,
      );
      return {
        queryKey: detailKey,
        queryFn: () => fetchAgentDetailWithAliases(queryClient, id, companyId),
        enabled: Boolean(
          enabled
          && companyId
          && id
          && !rosterAgentsById.has(id)
          && (hasUsableCachedDetail || !rosterInFlight),
        ),
        staleTime: AGENT_DETAIL_STALE_TIME_MS,
        refetchOnWindowFocus: false,
      };
    }),
  });

  const resolvedById = new Map<string, Agent>();
  let anyPending = false;
  if (enabled && companyId) {
    for (let index = 0; index < agentIds.length; index += 1) {
      const id = agentIds[index]!;
      const detailQuery = detailQueries[index];
      const detailKey = agentDetailQueryKey(id, companyId);
      const detailState = queryClient.getQueryState<Agent>(detailKey);
      const detailAgent =
        detailQuery && queryViewKind(detailQuery) !== "error" && detailQuery.data?.companyId === companyId
          ? detailQuery.data
          : undefined;
      const rosterAgent = rosterAgentsById.get(id);
      const preferDetail = Boolean(
        detailAgent
        && (
          !rosterAgent
          || (
            !detailState?.isInvalidated
            && (Boolean(rosterState?.isInvalidated) || (detailQuery?.dataUpdatedAt ?? 0) > roster.dataUpdatedAt)
          )
        ),
      );
      const chosen = preferDetail ? detailAgent : (rosterAgent ?? detailAgent);
      if (chosen) {
        resolvedById.set(id, chosen);
      } else if (rosterInFlight || detailQuery?.isPending) {
        anyPending = true;
      }
    }
  }
  return { agentsById: resolvedById, isPending: anyPending };
}

function isProviderApiRunnerAgent(agent: { adapterType?: string; adapterConfig?: Record<string, unknown> | null } | undefined): boolean {
  if (!agent || agent.adapterType !== "paperclip_runner") return false;
  const provider = agent.adapterConfig?.provider;
  return provider === "azure_foundry" || provider === "cursor_cloud";
}

/** Environment requirements affect navigation, including manual task panels. */
export function useAgentEnvironmentSlots(slots: ResolvedPluginSlot[], agentId: string | null | undefined, companyId: string | null | undefined) {
  const required = slots.some(slot => slot.agentEnvironmentDriver);
  const enabled = required && Boolean(agentId && companyId);
  const requestedIds = useMemo(() => (enabled && agentId ? [agentId] : EMPTY_AGENT_IDS), [enabled, agentId]);
  const { agentsById, isPending: agentPending } = useRosterOrDetailAgents(requestedIds, companyId, enabled);
  const config = agentId ? agentsById.get(agentId) : undefined;
  const providerApiPlacement = isProviderApiRunnerAgent(config);
  const inherits = !!config && !providerApiPlacement && config.defaultEnvironmentId == null;
  const instance = useQuery({
    queryKey: queryKeys.instance.settings,
    queryFn: () => instanceSettingsApi.get(),
    enabled: inherits,
  });
  const environmentId = providerApiPlacement
    ? null
    : (config?.defaultEnvironmentId
      ?? (inherits && queryViewKind(instance) !== "error" ? instance.data?.defaultEnvironmentId : null));
  const environments = useQuery(
    companyEnvironmentsQuery(companyId, { enabled: Boolean(environmentId) }),
  );
  const environment = environmentId && queryViewKind(environments) !== "error"
    ? environments.data?.find(environment => environment.id === environmentId) : undefined;
  const filtered = useMemo(() => slots.filter(slot => !slot.agentEnvironmentDriver
    || (environment?.driver === "plugin" && environment.pluginDriver?.pluginKey === slot.pluginKey
      && environment.pluginDriver?.driverKey === slot.agentEnvironmentDriver)), [slots, environment]);
  return {
    slots: filtered,
    isLoading: enabled && (agentPending || (inherits && instance.isPending) || (Boolean(environmentId) && environments.isPending)),
  };
}
