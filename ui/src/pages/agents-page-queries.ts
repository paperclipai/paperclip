import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { InstanceSettings } from "@paperclipai/shared";
import { agentsApi } from "../api/agents";
import { builtInAgentsApi } from "../api/builtInAgents";
import { environmentsApi } from "../api/environments";
import { heartbeatsApi } from "../api/heartbeats";
import { instanceSettingsApi } from "../api/instanceSettings";
import { usePublishSharedQueryData, useSharedPollingQuery } from "../hooks/useSharedPolling";
import { companyAgentsQuery } from "../lib/company-agents-query";
import { LIVE_EVENT_FREE_STALE_TIME_MS } from "../lib/live-reconcile";
import { queryKeys } from "../lib/queryKeys";

/** Page metadata reads stay fresh for 60s; mutations and live events invalidate immediately. */
export const AGENTS_PAGE_METADATA_STALE_TIME_MS = 60_000;
const SHARED_LIVE_RUNS_STALE_TIME_MS = 30_000;

export type InstanceDefaultEnvironmentStatus = "resolved" | "loading" | "error";

export function useAgentsPageQueries(
  selectedCompanyId: string | null,
  effectiveView: "list" | "org",
) {
  const queryClient = useQueryClient();
  const cachedInstanceSettings = queryClient.getQueryData<InstanceSettings>(queryKeys.instance.settings);

  // Share boot-warmed experimental settings so wave-1 queries never wait on /api/instance/settings.
  const { data: experimentalSettings } = useQuery({
    queryKey: queryKeys.instance.experimentalSettings,
    queryFn: () =>
      typeof instanceSettingsApi.getExperimental === "function"
        ? instanceSettingsApi.getExperimental()
        : instanceSettingsApi.get().then((settings) => settings.experimental),
    enabled: !!selectedCompanyId && !cachedInstanceSettings?.experimental,
    staleTime: LIVE_EVENT_FREE_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });

  const experimental = experimentalSettings ?? cachedInstanceSettings?.experimental;
  const builtInAgentsEnabled = experimental?.enableBuiltInAgents === true;
  const environmentsEnabled = experimental?.enableEnvironments === true;

  const instanceSettingsQuery = useQuery({
    queryKey: queryKeys.instance.settings,
    queryFn: () => instanceSettingsApi.get(),
    enabled: !!selectedCompanyId && environmentsEnabled,
    staleTime: AGENTS_PAGE_METADATA_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
  const resolvedInstanceSettings = instanceSettingsQuery.data ?? cachedInstanceSettings;
  const instanceDefaultEnvironmentStatus: InstanceDefaultEnvironmentStatus =
    !environmentsEnabled || resolvedInstanceSettings !== undefined
      ? "resolved"
      : instanceSettingsQuery.status === "error"
        ? "error"
        : "loading";

  const { data: builtInAgents } = useQuery({
    queryKey: queryKeys.builtInAgents.list(selectedCompanyId!),
    queryFn: () => builtInAgentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId && builtInAgentsEnabled,
    staleTime: AGENTS_PAGE_METADATA_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });

  const agentsQuery = useQuery({
    ...companyAgentsQuery(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });

  const { data: orgTree } = useQuery({
    queryKey: queryKeys.org(selectedCompanyId!),
    queryFn: () => agentsApi.org(selectedCompanyId!),
    enabled: !!selectedCompanyId && effectiveView === "org",
    staleTime: AGENTS_PAGE_METADATA_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });

  const { data: environments } = useQuery({
    queryKey: queryKeys.environments.list(selectedCompanyId!),
    queryFn: () => environmentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId && environmentsEnabled,
    staleTime: AGENTS_PAGE_METADATA_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });

  const { data: environmentCapabilities } = useQuery({
    queryKey: queryKeys.environments.capabilities(selectedCompanyId!),
    queryFn: () => environmentsApi.capabilities(selectedCompanyId!),
    enabled: !!selectedCompanyId && environmentsEnabled,
    staleTime: AGENTS_PAGE_METADATA_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });

  const liveRunsQueryKey = queryKeys.liveRuns(selectedCompanyId!);
  const sharedRuns = useSharedPollingQuery({
    companyId: selectedCompanyId,
    resourceKey: "live-runs",
    queryKey: liveRunsQueryKey,
    enabled: !!selectedCompanyId,
    refetchInterval: false,
    leaderOnly: true,
  });
  const { data: runs, dataUpdatedAt: runsUpdatedAt } = useQuery({
    queryKey: liveRunsQueryKey,
    queryFn: () => heartbeatsApi.liveRunsForCompany(selectedCompanyId!),
    enabled: sharedRuns.enabled,
    refetchInterval: sharedRuns.refetchInterval,
    staleTime: SHARED_LIVE_RUNS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
  usePublishSharedQueryData(sharedRuns, runs, runsUpdatedAt);

  return {
    agentsQuery, builtInAgentsEnabled, builtInAgents, environmentsEnabled, environments,
    environmentCapabilities, orgTree, runs, instanceDefaultEnvironmentStatus,
    instanceDefaultEnvironmentId: resolvedInstanceSettings?.defaultEnvironmentId ?? null,
  };
}
