import { accessApi } from "@/api/access";
import { foldersApi } from "@/api/folders";
import { heartbeatsApi } from "@/api/heartbeats";
import { issuesApi } from "@/api/issues";
import { routinesApi } from "@/api/routines";
import { queryKeys } from "@/lib/queryKeys";

export const ROUTINES_LIST_STALE_TIME_MS = 30_000;
export const ROUTINES_LIVE_RUNS_STALE_TIME_MS = 15_000;
export const ROUTINES_DIRECTORY_STALE_TIME_MS = 60_000;

export function routineListQueryOptions(
  companyId: string,
  options?: { view?: "list"; q?: string },
) {
  const baseKey = queryKeys.routines.list(companyId);
  const queryKey: readonly string[] =
    options?.view === "list" && options.q
      ? [...baseKey, "list", "search", options.q]
      : options?.view === "list"
        ? [...baseKey, "list"]
        : baseKey;
  return {
    queryKey,
    queryFn: () =>
      options?.view === "list" && options.q
        ? routinesApi.list(companyId, { view: "list", q: options.q })
        : options?.view === "list"
          ? routinesApi.list(companyId, { view: "list" })
          : routinesApi.list(companyId),
    staleTime: ROUTINES_LIST_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  };
}

export function routineFoldersQueryOptions(
  companyId: string,
  options?: { timeoutMs?: number },
) {
  return {
    queryKey: queryKeys.folders.list(companyId, "routine"),
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      foldersApi.list(
        companyId,
        "routine",
        options?.timeoutMs !== undefined ? { signal, timeoutMs: options.timeoutMs } : { signal },
      ),
    staleTime: ROUTINES_DIRECTORY_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  };
}

export function routineUserDirectoryQueryOptions(companyId: string) {
  return {
    queryKey: queryKeys.access.companyUserDirectory(companyId),
    queryFn: ({ signal }: { signal: AbortSignal }) => accessApi.listUserDirectory(companyId, { signal }),
    staleTime: ROUTINES_DIRECTORY_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  };
}

export function routineRecentRunsQueryOptions(companyId: string) {
  return {
    queryKey: [...queryKeys.issues.list(companyId), "routine-executions"] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      issuesApi.list(companyId, { originKind: "routine_execution" }, { signal }),
    staleTime: ROUTINES_LIST_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  };
}

export function routineLiveRunsQueryOptions(companyId: string) {
  return {
    queryKey: queryKeys.liveRuns(companyId),
    queryFn: () => heartbeatsApi.liveRunsForCompany(companyId),
    staleTime: ROUTINES_LIVE_RUNS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  };
}
