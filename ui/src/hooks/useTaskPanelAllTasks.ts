import { useQuery } from "@tanstack/react-query";
import { issuesApi } from "@/api/issues";
import { queryKeys } from "@/lib/queryKeys";

/** The side panel browses the most recently updated tasks; older ones live on the Tasks page. */
export const TASK_PANEL_ALL_TASKS_LIMIT = 200;

export function taskPanelAllTasksQueryKey(companyId: string) {
  return [...queryKeys.issues.list(companyId), "side-panel-browse", TASK_PANEL_ALL_TASKS_LIMIT] as const;
}

/** Every task in the company, last updated first, for the side panel's All tasks list. */
export function useTaskPanelAllTasks(companyId: string, enabled = true) {
  return useQuery({
    queryKey: taskPanelAllTasksQueryKey(companyId),
    queryFn: ({ signal }) =>
      issuesApi.listCompact(
        companyId,
        { projection: "index", sortField: "updated", sortDir: "desc", limit: TASK_PANEL_ALL_TASKS_LIMIT },
        { signal },
      ),
    enabled: Boolean(companyId) && enabled,
    staleTime: 15_000,
  });
}
