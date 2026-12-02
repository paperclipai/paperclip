import { lazy, Suspense, useEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { issuesApi } from "@/api/issues";
import { QueryErrorState } from "@/components/QueryView";
import { useAccountBoundMutation } from "@/hooks/useAccountBoundMutation";
import { queryKeys } from "@/lib/queryKeys";

const TaskDetailSurface = lazy(() => import("@/pages/IssueDetail").then(module => ({ default: module.TaskDetailSurface })));

export function ChatRailConversation({ chat, userId }: { chat: Issue; userId: string | null }) {
  const { companyId, id, conversationAgentId } = chat;
  const client = useQueryClient();
  const agent = useQuery({
    queryKey: [...queryKeys.agents.detail(conversationAgentId!), companyId],
    queryFn: () => agentsApi.get(conversationAgentId!, companyId),
    enabled: !!conversationAgentId,
  });
  const read = useAccountBoundMutation({
    mutationFn: () => issuesApi.markRead(id),
    onSuccess: () => { void client.invalidateQueries({ queryKey: queryKeys.agentChats.list(companyId, userId) }); },
  });
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    read.mutate();
  }, [read.mutate]);

  const loading = <p role="status" className="p-4 text-sm text-muted-foreground">Loading conversation…</p>;
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-3">
      {read.isError && <p role="alert" className="text-xs text-destructive">
        Couldn’t mark this conversation read. <button type="button" className="underline" onClick={() => read.mutate()}>Retry</button>
      </p>}
      {agent.error
        ? <QueryErrorState error={agent.error} onRetry={() => void agent.refetch()} />
        : agent.data?.companyId === companyId
          ? <Suspense fallback={loading}>
              <TaskDetailSurface embedded conversation={{ issue: chat, agent: agent.data, ensureIssue: async () => chat }} />
            </Suspense>
          : loading}
    </div>
  );
}
