import { useContext } from "react";
import type { InstanceExperimentalSettings } from "@paperclipai/shared";
import { QueryClient, QueryClientContext, useQuery } from "@tanstack/react-query";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { queryKeys } from "@/lib/queryKeys";

/** On only when opted in via Settings -> Experimental -> Dotta's Right Task. */
export function resolveDottasRightTaskEnabled(
  settings: Partial<Pick<InstanceExperimentalSettings, "enableDottasRightTask">> | null | undefined,
): boolean {
  return settings?.enableDottasRightTask === true;
}

let detachedClient: QueryClient | null = null;
function getDetachedClient(): QueryClient {
  detachedClient ??= new QueryClient();
  return detachedClient;
}

/**
 * Dotta's Right Task (Settings -> Experimental): renders tasks opened in the
 * right side panel using the real TaskDetailSurface (matching the center pane
 * layout and composer alignment) with an Open task link and breadcrumb
 * drill-down for sub-panel views. Off by default and safe without a
 * QueryClientProvider so isolated unit tests keep the legacy TaskPanelReader.
 */
export function useDottasRightTaskEnabled(): { enabled: boolean; loaded: boolean } {
  const contextClient = useContext(QueryClientContext);
  const query = useQuery(
    {
      queryKey: queryKeys.instance.experimentalSettings,
      queryFn: () => instanceSettingsApi.getExperimental(),
      enabled: contextClient != null,
    },
    contextClient ?? getDetachedClient(),
  );

  if (!contextClient) return { enabled: false, loaded: true };

  return {
    enabled: resolveDottasRightTaskEnabled(query.data),
    loaded: query.isFetched,
  };
}
