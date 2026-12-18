import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleDashed } from "lucide-react";
import { StatusIcon } from "@/components/StatusIcon";
import { getIssueDetailQueryOptions, ISSUE_DETAIL_STALE_TIME_MS } from "@/lib/issueDetailCache";
import { taskStatusIconProps } from "@/lib/task-status-presentation";

/** A task tab wears its task's status, read from the same cache entry as the reader below it. */
export function TaskPanelTabIcon({ taskRef }: { taskRef: string }) {
  const queryClient = useQueryClient();
  const { data: issue } = useQuery({
    ...getIssueDetailQueryOptions(queryClient, taskRef),
    staleTime: ISSUE_DETAIL_STALE_TIME_MS,
  });
  return issue ? <StatusIcon {...taskStatusIconProps(issue)} size="sm" /> : <CircleDashed aria-hidden />;
}
