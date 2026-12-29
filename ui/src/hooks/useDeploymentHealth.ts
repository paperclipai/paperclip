import { useQuery } from "@tanstack/react-query";
import { healthApi, type HealthStatus } from "@/api/health";
import { queryKeys } from "@/lib/queryKeys";

/**
 * Reads host-neutral deployment health metadata from the app-wide health query cache.
 * CloudAccessGate owns the fetch; disabling this observer's query function
 * prevents consumers from adding another health request when they mount.
 */
export function useDeploymentHealthStatus(): {
  health: HealthStatus | null;
  isReady: boolean;
  isError: boolean;
} {
  const healthQuery = useQuery({
    queryKey: queryKeys.health,
    queryFn: () => healthApi.get(),
    enabled: false,
  });

  return {
    health: healthQuery.data ?? null,
    isReady: healthQuery.data !== undefined && !healthQuery.isError,
    isError: healthQuery.isError,
  };
}

export function useDeploymentHealth(): HealthStatus | null {
  return useDeploymentHealthStatus().health;
}
