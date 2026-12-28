import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { ISSUE_SUMMARIES_MAX_IDS } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import type { IssueChatComment } from "@/lib/issue-chat-messages";
import { queryKeys } from "@/lib/queryKeys";
import type { TaskChatLinkedTask } from "./task-chat-model";

export function useChatSourceTasks(companyId: string | null | undefined, comments: readonly IssueChatComment[]) {
  const { userId } = useCoordinatorWorkspaceEnabled();
  const ids = useMemo(() => [...new Set(comments.flatMap((comment) => comment.metadata?.chatMessage?.sourceTaskId ?? []))]
    .slice(-ISSUE_SUMMARIES_MAX_IDS).sort(), [comments]);
  const { data } = useQuery({
    queryKey: queryKeys.issues.summaryBatch(companyId ?? "__none__", userId, ids),
    queryFn: ({ signal }) => issuesApi.summaries(companyId!, ids, { signal }),
    enabled: !!companyId && !!userId && ids.length > 0,
  });
  return useMemo(() => new Map<string, TaskChatLinkedTask>((data ?? []).map((task) => [task.id, {
    id: task.id, issueId: task.id, identifier: task.identifier ?? null, title: task.title, status: task.status,
  }])), [data]);
}
