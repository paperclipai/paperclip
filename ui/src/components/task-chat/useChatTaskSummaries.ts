import { useMemo } from "react";
import { useQueries, type UseQueryResult } from "@tanstack/react-query";
import { ISSUE_SUMMARIES_MAX_IDS, type ConversationTaskHandoff, type IssueSummary } from "@paperclipai/shared";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import type { IssueChatComment } from "@/lib/issue-chat-messages";
import { issueSummaryBatchQuery } from "@/lib/issue-summary-batch-query";
import { taskStatusIconProps } from "@/lib/task-status-presentation";
import type { TaskChatLinkedTask } from "./task-chat-model";

const loadedSummaries = (results: UseQueryResult<IssueSummary[]>[]) => results.flatMap((result) => result.data ?? []);

export function useChatTaskSummaries(
  companyId: string | null | undefined,
  comments: readonly IssueChatComment[],
  handoffs: readonly ConversationTaskHandoff[],
) {
  const { userId } = useCoordinatorWorkspaceEnabled();
  const batches = useMemo(() => {
    const ids = [...new Set([
      ...comments.flatMap((comment) => comment.metadata?.chatMessage?.sourceTaskId ?? []),
      ...handoffs.map((handoff) => handoff.issueId),
    ])].sort();
    return Array.from({ length: Math.ceil(ids.length / ISSUE_SUMMARIES_MAX_IDS) }, (_, index) =>
      ids.slice(index * ISSUE_SUMMARIES_MAX_IDS, (index + 1) * ISSUE_SUMMARIES_MAX_IDS));
  }, [comments, handoffs]);
  const summaries = useQueries({
    queries: batches.map((ids) => ({
      ...issueSummaryBatchQuery(companyId, userId, ids),
      enabled: !!companyId && !!userId,
      placeholderData: (previous: IssueSummary[] | undefined) => previous,
    })),
    combine: loadedSummaries,
  });
  return useMemo(() => {
    const tasks = new Map<string, TaskChatLinkedTask>(summaries.map((task) => [task.id, {
      ...taskStatusIconProps(task),
      id: task.id, issueId: task.id, identifier: task.identifier ?? null, title: task.title, status: task.status,
    }]));
    const linkedHandoffs = handoffs.map((handoff) => {
      const task = tasks.get(handoff.issueId);
      return task ? { ...handoff, ...taskStatusIconProps({ ...task, status: handoff.status }), status: handoff.status } : handoff;
    });
    return { tasks, handoffs: linkedHandoffs };
  }, [summaries, handoffs]);
}
