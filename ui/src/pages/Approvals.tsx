import { useCallback, useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ShieldCheck } from "lucide-react";
import type { Agent, Approval, AttentionItem } from "@paperclipai/shared";
import { useLocation, useNavigate } from "@/lib/router";
import { Tabs } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { agentsApi } from "../api/agents";
import { useAccountSessionQuery } from "../api/companies-query";
import { approvalsApi } from "../api/approvals";
import { describeError } from "../api/errors";
import { ApprovalCard } from "../components/ApprovalCard";
import { AttentionQueueRow } from "../components/AttentionQueueRow";
import { PageSkeleton } from "../components/PageSkeleton";
import { PageTabBar } from "../components/PageTabBar";
import { QueryErrorState } from "../components/QueryView";
import { TaskReviewApprovalActions } from "../components/TaskReviewApprovalActions";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useCompany } from "../context/CompanyContext";
import { useApprovalQueue } from "../hooks/useApprovalQueue";
import { attentionOtherAudienceUserId } from "../lib/attention-close";
import { queryKeys } from "../lib/queryKeys";
import { ReviewRow } from "./apps/ReviewQueueCard";

function startsExpanded(item: AttentionItem) {
  return (item.sourceKind === "review" && item.inlineResolvable)
    || item.subject.metadata?.kind === "connection_intent"
    || item.subject.metadata?.kind === "request_item_verdicts"
    || item.subject.metadata?.requestKind === "connection"
    || item.subject.metadata?.requestKind === "tool_action";
}

export function Approvals() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const navigate = useNavigate();
  const location = useLocation();
  const tab = location.pathname.endsWith("/all") ? "all" : "pending";
  const session = useAccountSessionQuery();
  const { entries, attention, board, tools, userId, accountReady } = useApprovalQueue(selectedCompanyId);
  const [expansion, setExpansion] = useState<Record<string, boolean>>({});

  const toggle = useCallback((item: AttentionItem) => {
    setExpansion((previous) => ({ ...previous, [item.id]: !(previous[item.id] ?? startsExpanded(item)) }));
  }, []);

  useEffect(() => {
    setBreadcrumbs([{ label: "Approvals" }]);
  }, [setBreadcrumbs]);

  const { data: agents } = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId!),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId && accountReady,
  });
  const agentMap = useMemo(() => new Map(agents?.map((agent) => [agent.id, agent])), [agents]);
  const otherBoardRequests = useMemo(() => (board.data ?? [])
    .filter((approval) => approval.status !== "pending" || approval.type === "budget_override_required")
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()), [board.data]);

  if (!selectedCompanyId) {
    return <p className="text-sm text-muted-foreground">Select an organization first.</p>;
  }

  if (!accountReady && session.isError) {
    return <QueryErrorState size="page" error={session.error} action="load approvals" onRetry={() => void session.refetch()} retrying={session.isFetching} />;
  }

  const sources = [
    { label: "approval requests", query: attention },
    { label: "board approvals", query: board },
    { label: "tool reviews", query: tools },
  ];
  const loading = !accountReady || sources.some(({ query }) => query.isLoading);
  const errors = sources.filter(({ query }) => query.isError && query.data === undefined);

  return (
    <div className="space-y-4">
      <Tabs value={tab} onValueChange={(value) => navigate(value === "all" ? "/approvals/all" : "/approvals")}>
        <PageTabBar
          value={tab}
          onValueChange={(value) => navigate(value === "all" ? "/approvals/all" : "/approvals")}
          items={[
            { value: "pending", label: <>Pending{entries.length > 0 && <Badge variant="secondary" className="ml-1.5">{entries.length}</Badge>}</> },
            { value: "all", label: "All" },
          ]}
        />
      </Tabs>

      {loading ? <PageSkeleton variant="approvals" /> : (
        <>
          {errors.map(({ label, query }) => (
            <QueryErrorState key={label} error={query.error} action={`load ${label}`} onRetry={() => void query.refetch()} retrying={query.isFetching} />
          ))}
          <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
            {entries.map(({ kind, item, key }) => {
              if (kind === "board") {
                return <BoardApprovalRow key={key} approval={item} agent={agentMap.get(item.requestedByAgentId ?? "")} />;
              }
              if (kind === "tool") {
                return <ReviewRow key={key} companyId={selectedCompanyId} item={item} plain={false} decision showTaskLink agent={agentMap.get(item.requestedByAgentId ?? "")} />;
              }
              const reviewActions = item.sourceKind === "review" && !item.inlineResolvable
                && !attentionOtherAudienceUserId(item, userId) ? <TaskReviewApprovalActions item={item} /> : undefined;
              return (
                <AttentionQueueRow
                  key={key}
                  item={item}
                  companyId={selectedCompanyId}
                  agentMap={agentMap}
                  currentUserId={userId}
                  expanded={expansion[item.id] ?? startsExpanded(item)}
                  onToggleExpand={toggle}
                  approvalQueue
                  reviewActions={reviewActions}
                />
              );
            })}
          </div>

          {!entries.length && !errors.length && (
            <div className="flex flex-col items-center justify-center gap-3 py-16 text-center">
              <ShieldCheck className="size-8 text-muted-foreground" aria-hidden />
              <p className="text-sm text-muted-foreground">Nothing waiting for approval.</p>
            </div>
          )}

          {tab === "all" && otherBoardRequests.length > 0 && (
            <section className="grid grid-cols-[minmax(0,1fr)] gap-3" aria-label="Board approval records">
              <h2 className="text-sm font-medium text-muted-foreground">Board approval records</h2>
              {otherBoardRequests.map((approval) => (
                <BoardApprovalRow key={approval.id} approval={approval} agent={agentMap.get(approval.requestedByAgentId ?? "")} />
              ))}
            </section>
          )}
        </>
      )}
    </div>
  );
}

function BoardApprovalRow({ approval, agent }: { approval: Approval; agent?: Agent }) {
  const client = useQueryClient();
  const resolution = useMutation({
    mutationFn: (action: "approve" | "reject") => approvalsApi[action](approval.id),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: queryKeys.approvals.list(approval.companyId) });
      void client.invalidateQueries({ queryKey: queryKeys.approvals.detail(approval.id) });
      void client.invalidateQueries({ queryKey: queryKeys.attention(approval.companyId) });
    },
  });
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-2">
      <ApprovalCard
        approval={approval}
        requesterAgent={agent ?? null}
        detailLink={`/approvals/${approval.id}`}
        onApprove={() => resolution.mutate("approve")}
        onReject={() => resolution.mutate("reject")}
        isPending={resolution.isPending}
        pendingAction={resolution.isPending ? resolution.variables : null}
      />
      {resolution.error && <p role="alert" className="text-sm text-destructive">{describeError(resolution.error).body}</p>}
    </div>
  );
}
