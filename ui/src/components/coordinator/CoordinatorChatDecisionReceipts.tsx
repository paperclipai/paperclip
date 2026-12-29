import { useMemo } from "react";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import type { DecisionHistoryItem, DecisionHistoryPage } from "@paperclipai/shared";
import { Check, MessageSquare, RotateCcw, X } from "lucide-react";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { resolveCanonicalIssueId } from "@/lib/issue-chat-bootstrap";
import { CoordinatorChatLine } from "./CoordinatorChatLine";
import { Button } from "@/components/ui/button";
import {
  COORDINATOR_CHAT_PROJECTION_STALE_TIME_MS,
  getViewerScopedChatProjection,
} from "./CoordinatorChatTaskHandoffs";

export function useCoordinatorChatDecisionReceipts(issueId: string | null, conversationMode: boolean | undefined) {
  const queryClient = useQueryClient();
  const canonicalIssueId = resolveCanonicalIssueId(queryClient, issueId);
  const { enabled, userId } = useCoordinatorWorkspaceEnabled();
  const active = enabled && !!canonicalIssueId && !!userId && conversationMode === true;
  const query = useInfiniteQuery({
    queryKey: ["issues", "decision-receipts", canonicalIssueId, userId],
    enabled: active,
    staleTime: COORDINATOR_CHAT_PROJECTION_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({ limit: "100" });
      if (pageParam) params.set("cursor", pageParam);
      const path = `/issues/${canonicalIssueId}/decision-receipts?${params}`;
      return getViewerScopedChatProjection<DecisionHistoryPage>(path, userId!, signal);
    },
    getNextPageParam: page => page.nextCursor,
    });
  const accessUnavailable = !!query.error && "status" in query.error && [401, 403, 404].includes(Number(query.error.status));
  const receipts = useMemo(() => {
    if (!enabled || !conversationMode || accessUnavailable) return [];
    // Overlapping pages after a live invalidation represent the same event.
    return [...new Map((query.data?.pages ?? []).flatMap(page => page.items).map(item => [item.id, item])).values()];
  }, [enabled, conversationMode, query.data, accessUnavailable]);
  return { ...query, receipts, enabled: active };
}

/**
 * A closed request on a task linked to this chat. It already happened, so it is
 * a quiet line in the feed and not a card.
 */
export function CoordinatorChatDecisionReceipt({ receipt }: { receipt: DecisionHistoryItem }) {
  const Icon = receipt.outcome === "answered" ? MessageSquare : receipt.outcome === "changes_requested" ? RotateCcw : receipt.outcome === "rejected" ? X : Check;
  // The server sends `action: null` when no person decided: the request expired,
  // was superseded or closed with its task. Italics set those apart from an answer.
  const closedWithoutPerson = receipt.action === null;
  return <CoordinatorChatLine
    to={receipt.href}
    data-testid="coordinator-chat-decision-receipt"
    icon={<Icon className="size-3.5" aria-hidden="true" />}
    lead={receipt.label}
    leadClassName={closedWithoutPerson ? "italic" : undefined}
    title={receipt.title}
    identifier={receipt.issueIdentifier}
    at={receipt.resolvedAt}
  />;
}

export function CoordinatorChatReceiptStatus({ query, scroll = false }: { scroll?: boolean; query: ReturnType<typeof useCoordinatorChatDecisionReceipts> }) {
  if (!query.enabled) return null;
  if (query.isError) return <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
    <span>Decision updates couldn’t load.</span><Button size="sm" variant="ghost" onClick={() => void query.refetch()}>Retry</Button>
  </div>;
  if (!scroll && query.hasNextPage) return <Button size="sm" variant="ghost" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
    {query.isFetchingNextPage ? "Loading earlier decisions…" : "Load earlier decisions"}
  </Button>;
  return null;
}
