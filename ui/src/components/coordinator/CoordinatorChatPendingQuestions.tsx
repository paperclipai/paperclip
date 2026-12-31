import { lazy, Suspense } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { AttentionItem } from "@paperclipai/shared";
import { ArrowUpRight, ChevronRight } from "lucide-react";
import { useTaskPanelPeek } from "@/context/TaskPanelPeekContext";
import { Link } from "@/lib/router";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { resolveCanonicalIssueId } from "@/lib/issue-chat-bootstrap";
const LazyAttentionInteractionResolver = lazy(() =>
  import("@/components/AttentionInteractionResolver").then((m) => ({
    default: m.AttentionInteractionResolver,
  })),
);
import { Button } from "@/components/ui/button";
import { ANALYTICS_MASK_CLASS, ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";
import {
  COORDINATOR_CHAT_PROJECTION_STALE_TIME_MS,
  getViewerScopedChatProjection,
} from "./CoordinatorChatTaskHandoffs";

const EMPTY_QUESTIONS: AttentionItem[] = [];

/** A read projection of the task's question, never a second conversation form. */
export function useCoordinatorChatPendingQuestions(issueId: string | null, conversationMode: boolean | undefined) {
  const queryClient = useQueryClient();
  const canonicalIssueId = resolveCanonicalIssueId(queryClient, issueId);
  const { enabled, userId } = useCoordinatorWorkspaceEnabled();
  const active = enabled && !!canonicalIssueId && !!userId && conversationMode === true;
  const query = useQuery({
    queryKey: ["issues", "pending-questions", canonicalIssueId, userId],
    enabled: active,
    staleTime: COORDINATOR_CHAT_PROJECTION_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    queryFn: ({ signal }) => {
      const path = `/issues/${canonicalIssueId}/pending-questions`;
      return getViewerScopedChatProjection<AttentionItem[]>(path, userId!, signal);
    },
    });
  const accessUnavailable = !!query.error && "status" in query.error && [401, 403, 404].includes(Number(query.error.status));
  return { ...query, enabled: active, questions: active && !accessUnavailable ? query.data ?? EMPTY_QUESTIONS : EMPTY_QUESTIONS };
}

export function CoordinatorChatPendingQuestion({ item }: { item: AttentionItem }) {
  const { userId } = useCoordinatorWorkspaceEnabled();
  const peek = useTaskPanelPeek();
  const task = item.relatedIssue;
  if (!task) return null;
  const taskRef = task.identifier ?? task.id;
  const href = `${(task.href ?? `/issues/${taskRef}`).split("#")[0]}#interaction-${item.subject.id}`;
  const opensInSidePanel = Boolean(
    peek?.opensOnClick
    && !peek.currentTaskRefs.includes(task.id)
    && (!task.identifier || !peek.currentTaskRefs.includes(task.identifier)),
  );
  const OpenIcon = opensInSidePanel ? ChevronRight : ArrowUpRight;
  return <section data-testid="coordinator-chat-pending-question" className="space-y-3">
    <p className="text-sm text-muted-foreground">{item.originAgentName ?? "Your agent"} needs your input on {task.title ? <span className={ANALYTICS_WORK_CONTENT_CLASS}>{task.title}</span> : (task.identifier ?? "this task")}.</p>
    <article data-decision-card className="rounded-xl border border-border bg-card p-(--sz-18px) shadow-sm">
      <Suspense fallback={null}>
        <LazyAttentionInteractionResolver companyId={task.companyId} issueId={task.id} interactionId={item.subject.id} initialInteraction={item.interaction} currentUserId={userId} presentation="task-question" footerSlot={<Link to={href} className="flex max-w-full items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground">
          <span className="shrink-0 font-medium">{task.identifier ?? "Open task"}</span><span className={cn("truncate", ANALYTICS_MASK_CLASS)}>{task.title}</span><OpenIcon className="size-3.5 shrink-0" aria-hidden="true" />
        </Link>} />
      </Suspense>

    </article>
  </section>;
}

export function CoordinatorChatQuestionStatus({ query }: { query: ReturnType<typeof useCoordinatorChatPendingQuestions> }) {
  if (!query.enabled || !query.isError) return null;
  return <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
    <span>Task questions couldn’t load.</span><Button size="sm" variant="ghost" onClick={() => void query.refetch()}>Retry</Button>
  </div>;
}
