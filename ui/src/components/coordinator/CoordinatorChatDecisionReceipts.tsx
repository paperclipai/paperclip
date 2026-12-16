import { useMemo } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import type { DecisionHistoryItem, DecisionHistoryPage } from "@paperclipai/shared";
import { ArrowUpRight, Check, MessageSquare, RotateCcw, X } from "lucide-react";
import { api, detachInflightGet } from "@/api/client";
import { Link } from "@/lib/router";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { CoordinatorRelativeTime } from "./CoordinatorRelativeTime";
import { Button } from "@/components/ui/button";

const COORDINATOR_DECISION_RECEIPTS_STALE_TIME_MS = 30_000;
const inflightViewerByPath = new Map<string, { userId: string; count: number }>();

export function useCoordinatorChatDecisionReceipts(issueId: string | null, conversationMode: boolean | undefined) {
  const { enabled, userId } = useCoordinatorWorkspaceEnabled();
  const query = useInfiniteQuery({
    queryKey: ["issues", "decision-receipts", issueId, userId],
    enabled: enabled && !!issueId && !!userId && conversationMode === true,
    staleTime: COORDINATOR_DECISION_RECEIPTS_STALE_TIME_MS,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({ limit: "100" });
      if (pageParam) params.set("cursor", pageParam);
      const path = `/issues/${issueId}/decision-receipts?${params}`;
      // Coalesce concurrent reads for the same viewer, but never join an older
      // account's in-flight URL-only request after the session changes.
      const viewer = userId!;
      const active = inflightViewerByPath.get(path);
      let slot: { userId: string; count: number };
      if (active && active.userId === viewer) {
        active.count += 1;
        slot = active;
      } else {
        if (active) detachInflightGet(path);
        slot = { userId: viewer, count: 1 };
        inflightViewerByPath.set(path, slot);
      }
      return api.get<DecisionHistoryPage>(path, { signal, cache: "no-store" }).finally(() => {
        slot.count -= 1;
        if (slot.count <= 0 && inflightViewerByPath.get(path) === slot) {
          inflightViewerByPath.delete(path);
        }
      });
    },
    getNextPageParam: page => page.nextCursor,
    });
  const accessUnavailable = !!query.error && "status" in query.error && [401, 403, 404].includes(Number(query.error.status));
  const receipts = useMemo(() => {
    if (!enabled || !conversationMode || accessUnavailable) return [];
    // Overlapping pages after a live invalidation represent the same event.
    return [...new Map((query.data?.pages ?? []).flatMap(page => page.items).map(item => [item.id, item])).values()];
  }, [enabled, conversationMode, query.data, accessUnavailable]);
  return { ...query, receipts, enabled: enabled && conversationMode === true };
}

export function CoordinatorChatDecisionReceipt({ receipt }: { receipt: DecisionHistoryItem }) {
  const Icon = receipt.outcome === "answered" ? MessageSquare : receipt.outcome === "changes_requested" ? RotateCcw : receipt.outcome === "rejected" ? X : Check;
  return <Link to={receipt.href} className="coordinator-decision-receipt" data-testid="coordinator-chat-decision-receipt">
    <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    <span className="min-w-0 flex-1">
      <span className="block truncate text-sm font-medium">{receipt.label}</span>
      <span className="block truncate text-xs text-muted-foreground"><span className="font-mono">{receipt.issueIdentifier ?? receipt.issueId}</span> · {receipt.title}</span>
    </span>
    <CoordinatorRelativeTime value={receipt.resolvedAt} className="shrink-0 text-xs text-muted-foreground" />
    <ArrowUpRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
  </Link>;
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
