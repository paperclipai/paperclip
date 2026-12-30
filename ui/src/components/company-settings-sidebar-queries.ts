import { sidebarBadgesApi, sidebarBadgesJoinsQueryKey } from "@/api/sidebarBadges";
import { pluginsApi } from "@/api/plugins";
import { ApiError } from "@/api/client";
import { queryKeys } from "@/lib/queryKeys";

export function companySettingsJoinsBadgeQueryOptions(companyId: string | null) {
  return {
    queryKey: companyId
      ? sidebarBadgesJoinsQueryKey(companyId)
      : (["sidebar-badges", "__disabled__", "joins"] as const),
    queryFn: async () => {
      try {
        return await sidebarBadgesApi.get(companyId!, { scope: "joins" });
      } catch (error) {
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
          return null;
        }
        throw error;
      }
    },
    enabled: !!companyId,
    staleTime: 15_000,
    refetchInterval: 15_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
  };
}

export function companySettingsPluginsQueryOptions(enabled: boolean) {
  return {
    queryKey: queryKeys.plugins.all,
    queryFn: () => pluginsApi.list(),
    enabled,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  };
}
