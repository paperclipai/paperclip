import { useContext } from "react";
import type { InstanceExperimentalSettings } from "@paperclipai/shared";
import { QueryClient, QueryClientContext, useQuery } from "@tanstack/react-query";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { queryKeys } from "@/lib/queryKeys";
import { useCoordinatorWorkspaceEnabled } from "./useCoordinatorWorkspaceEnabled";

/** On by default unless explicitly opted out (`enableCombinedInboxTasks: false`). */
export function resolveCombinedInboxTasksEnabled(
  settings: Partial<Pick<InstanceExperimentalSettings, "enableCombinedInboxTasks" | "enableStreamlinedUi">> | null | undefined,
): boolean {
  return settings?.enableCombinedInboxTasks !== false;
}

let detachedClient: QueryClient | null = null;
function getDetachedClient(): QueryClient {
  detachedClient ??= new QueryClient();
  return detachedClient;
}

/**
 * Combined Inbox + Task List: Inbox is a set of views inside Tasks — no Inbox
 * nav row, the unread badge on Tasks, a Views menu on /issues, and /inbox/*
 * redirects. On by default unless an instance re-enables the legacy separate
 * Inbox in Settings > Experimental > Legacy (`enableCombinedInboxTasks: false`).
 */
export function useCombinedInboxTasksEnabled(): { enabled: boolean; loaded: boolean } {
  const contextClient = useContext(QueryClientContext);
  const coordinator = useCoordinatorWorkspaceEnabled();
  const query = useQuery(
    {
      queryKey: queryKeys.instance.experimentalSettings,
      queryFn: () => instanceSettingsApi.getExperimental(),
      enabled: contextClient != null,
    },
    contextClient ?? getDetachedClient(),
  );

  if (!contextClient) return { enabled: true, loaded: true };

  return {
    enabled: coordinator.enabled || resolveCombinedInboxTasksEnabled(query.data),
    loaded: coordinator.loaded && (coordinator.enabled || query.isFetched),
  };
}
