import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { InstanceSettings } from "@paperclipai/shared";
import { agentsApi } from "../api/agents";
import { builtInAgentsApi } from "../api/builtInAgents";
import { environmentsApi } from "../api/environments";
import { instanceSettingsApi } from "../api/instanceSettings";
import { isQueryViewSettled, type QueryViewKind } from "../components/QueryView";
import { usePageContentReady } from "../hooks/usePageContentReady";
import { useCompanyLiveRunsQuery } from "../hooks/useCompanyLiveRunsQuery";
import { companyAgentsQuery } from "../lib/company-agents-query";
import { LIVE_EVENT_FREE_STALE_TIME_MS } from "../lib/live-reconcile";
import { queryKeys } from "../lib/queryKeys";

/** Page metadata reads stay fresh for 60s; mutations and live events invalidate immediately. */
export const AGENTS_PAGE_METADATA_STALE_TIME_MS = 60_000;

export type InstanceDefaultEnvironmentStatus = "resolved" | "loading" | "error";

export function useAgentsPageQueries(
  selectedCompanyId: string | null,
  effectiveView: "list" | "org",
) {
  const queryClient = useQueryClient();
  const cachedInstanceSettings = queryClient.getQueryData<InstanceSettings>(queryKeys.instance.settings);

  // Share boot-warmed experimental settings so wave-1 queries never wait on /api/instance/settings.
  const experimentalSettingsQuery = useQuery({
    queryKey: queryKeys.instance.experimentalSettings,
    queryFn: () =>
      typeof instanceSettingsApi.getExperimental === "function"
        ? instanceSettingsApi.getExperimental()
        : instanceSettingsApi.get().then((settings) => settings.experimental),
    enabled: !!selectedCompanyId && !cachedInstanceSettings?.experimental,
    staleTime: LIVE_EVENT_FREE_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });

  const experimental = experimentalSettingsQuery.data ?? cachedInstanceSettings?.experimental;
  const experimentalStatus: InstanceDefaultEnvironmentStatus =
    !selectedCompanyId || experimental !== undefined
      ? "resolved"
      : experimentalSettingsQuery.status === "error"
        ? "error"
        : "loading";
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
    experimentalStatus !== "resolved"
      ? experimentalStatus
      : !environmentsEnabled || resolvedInstanceSettings !== undefined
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

  const orgTreeQuery = useQuery({
    queryKey: queryKeys.org(selectedCompanyId!),
    queryFn: () => agentsApi.org(selectedCompanyId!),
    enabled: !!selectedCompanyId && effectiveView === "org",
    staleTime: AGENTS_PAGE_METADATA_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
  const orgTree = orgTreeQuery.data;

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

  const { data: runs } = useCompanyLiveRunsQuery(selectedCompanyId);

  return {
    agentsQuery, orgTreeQuery, builtInAgentsEnabled, builtInAgents, environmentsEnabled, environments,
    environmentCapabilities, orgTree, runs, instanceDefaultEnvironmentStatus,
    instanceDefaultEnvironmentId: resolvedInstanceSettings?.defaultEnvironmentId ?? null,
  };
}

export function useAgentsPageReadiness({
  selectedCompanyId,
  requestedTab,
  effectiveView,
  agentsView,
  orgTreeView,
}: {
  selectedCompanyId: string | null;
  requestedTab: string;
  effectiveView: "list" | "org";
  agentsView: { kind: QueryViewKind };
  orgTreeView: { kind: QueryViewKind };
}) {
  const orgReady = effectiveView !== "org" || agentsView.kind === "error" || isQueryViewSettled(orgTreeView.kind);
  usePageContentReady(
    !selectedCompanyId || (isQueryViewSettled(agentsView.kind) && orgReady),
    null,
    { enabled: Boolean(selectedCompanyId) && requestedTab === "all" },
  );
}
