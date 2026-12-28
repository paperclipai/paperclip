import { useMemo } from "react";
import { useQueries, type UseQueryResult } from "@tanstack/react-query";
import { ISSUE_SUMMARIES_MAX_IDS, type IssueSummary } from "@paperclipai/shared";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import type { IssueChatComment } from "@/lib/issue-chat-messages";
import { issueSummaryBatchQuery } from "@/lib/issue-summary-batch-query";
import type { TaskChatLinkedTask } from "./task-chat-model";

function tasksById(results: UseQueryResult<IssueSummary[]>[]) {
  return new Map<string, TaskChatLinkedTask>(results.flatMap((result) => result.data ?? []).map((task) => [task.id, {
    id: task.id, issueId: task.id, identifier: task.identifier ?? null, title: task.title, status: task.status,
  }]));
}

export function useChatSourceTasks(companyId: string | null | undefined, comments: readonly IssueChatComment[]) {
  const { userId } = useCoordinatorWorkspaceEnabled();
  const batches = useMemo(() => {
    const ids = [...new Set(comments.flatMap((comment) => comment.metadata?.chatMessage?.sourceTaskId ?? []))].sort();
    return Array.from({ length: Math.ceil(ids.length / ISSUE_SUMMARIES_MAX_IDS) }, (_, index) =>
      ids.slice(index * ISSUE_SUMMARIES_MAX_IDS, (index + 1) * ISSUE_SUMMARIES_MAX_IDS));
  }, [comments]);
  return useQueries({
    queries: batches.map((ids) => ({
      ...issueSummaryBatchQuery(companyId, userId, ids),
      enabled: !!companyId && !!userId,
      placeholderData: (previous: IssueSummary[] | undefined) => previous,
    })),
    combine: tasksById,
  });
}
