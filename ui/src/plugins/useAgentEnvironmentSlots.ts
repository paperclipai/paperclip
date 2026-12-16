import { useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Agent } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { environmentsApi } from "@/api/environments";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { queryViewKind } from "@/components/QueryView";
import { queryKeys } from "@/lib/queryKeys";
import type { ResolvedPluginSlot } from "./slots";

/** Environment requirements affect navigation, including manual task panels. */
export function useAgentEnvironmentSlots(slots: ResolvedPluginSlot[], agentId: string | null | undefined, companyId: string | null | undefined) {
  const queryClient = useQueryClient();
  const required = slots.some(slot => slot.agentEnvironmentDriver);
  const enabled = required && Boolean(agentId && companyId);
  const detailKey = [...queryKeys.agents.detail(agentId ?? "pending"), companyId ?? null] as const;
  const hasCachedDetail = enabled && queryClient.getQueryData<Agent>(detailKey) !== undefined;
  const roster = useQuery<Agent[]>({
    queryKey: queryKeys.agents.list(companyId ?? "pending"),
    queryFn: () => agentsApi.list(companyId!),
    enabled: false,
  });
  const rosterAgent = enabled && queryViewKind(roster) !== "error" && Array.isArray(roster.data)
    ? roster.data.find(item => item.id === agentId && item.companyId === companyId)
    : undefined;
  const waitingForInFlightRoster = enabled && !hasCachedDetail && !rosterAgent && roster.fetchStatus === "fetching";
  const needAgentDetail = enabled && !rosterAgent && !waitingForInFlightRoster;
  const agent = useQuery({
    queryKey: detailKey,
    queryFn: () => agentsApi.get(agentId!, companyId!),
    enabled: needAgentDetail,
    staleTime: 60_000,
  });
  const detailConfig = enabled && agent.data?.companyId === companyId && queryViewKind(agent) !== "error"
    ? agent.data
    : undefined;
  const config = detailConfig ?? rosterAgent;
  const agentPending = !config && (
    waitingForInFlightRoster ||
    (needAgentDetail && agent.isPending)
  );
  const inherits = !!config && config.defaultEnvironmentId == null;
  const instance = useQuery({
    queryKey: queryKeys.instance.settings,
    queryFn: () => instanceSettingsApi.get(),
    enabled: inherits,
  });
  const environmentId = config?.defaultEnvironmentId
    ?? (inherits && queryViewKind(instance) !== "error" ? instance.data?.defaultEnvironmentId : null);
  const environments = useQuery({
    queryKey: queryKeys.environments.list(companyId ?? "pending"),
    queryFn: () => environmentsApi.list(companyId!),
    enabled: Boolean(environmentId),
  });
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
