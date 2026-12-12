import { useCallback } from "react";
import type { RoutineRun } from "@paperclipai/shared";
import { useAccountIdentity } from "@/api/companies-query";
import { recordStartedRoutineRunTask } from "@/lib/recent-tasks";

/**
 * Returns a callback for manual "Run now" successes. It adds the task that the
 * run created to the viewer's Recents, even though they have not opened it.
 */
export function useRecordRoutineRunInRecents() {
  const { userId, current } = useAccountIdentity();
  return useCallback((run: Pick<RoutineRun, "companyId" | "linkedIssueId"> | null | undefined) => {
    // Never write one account's history while the session still holds another.
    if (!current || !run?.linkedIssueId) return;
    recordStartedRoutineRunTask(run.companyId, run.linkedIssueId, userId);
  }, [current, userId]);
}
