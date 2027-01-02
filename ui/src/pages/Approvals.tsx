import { uiStyle } from "@/lib/ui-refresh";
import { describeError } from "../api/errors";
import { useEffect, useState } from "react";
import { useNavigate, useLocation } from "@/lib/router";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { approvalsApi } from "../api/approvals";
import { companyAgentsQuery } from "../lib/company-agents-query";
import { usePageContentReady } from "../hooks/usePageContentReady";
import { useCompany } from "../context/CompanyContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { queryKeys } from "../lib/queryKeys";
import { cn } from "../lib/utils";
import { PageTabBar } from "../components/PageTabBar";
import { Tabs } from "@/components/ui/tabs";
import { ShieldCheck } from "lucide-react";
import { ApprovalCard } from "../components/ApprovalCard";
import { PageSkeleton } from "../components/PageSkeleton";
import { isQueryViewSettled, QueryErrorState, useQueryView } from "../components/QueryView";
import { Badge } from "@/components/ui/badge";

type StatusFilter = "pending" | "all";

export function Approvals() {
  const { selectedCompanyId, loading: companiesLoading } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const pathSegment = location.pathname.split("/").pop() ?? "pending";
  const statusFilter: StatusFilter = pathSegment === "all" ? "all" : "pending";
  const [actionError, setActionError] = useState<{ id: string; message: string } | null>(null);

  useEffect(() => {
    setBreadcrumbs([{ label: "Approvals" }]);
  }, [setBreadcrumbs]);

  const approvalsQuery = useQuery({
    queryKey: queryKeys.approvals.list(selectedCompanyId!),
    queryFn: ({ signal }) => approvalsApi.list(selectedCompanyId!, undefined, { signal }),
    enabled: !!selectedCompanyId,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const { data } = approvalsQuery;
  const approvalsView = useQueryView(approvalsQuery);

  const { data: agents } = useQuery({
    ...companyAgentsQuery(selectedCompanyId ?? ""),
    enabled: !!selectedCompanyId,
  });

  usePageContentReady(
    (!selectedCompanyId && !companiesLoading) || (Boolean(selectedCompanyId) && isQueryViewSettled(approvalsView.kind)),
  );

  const approveMutation = useMutation({
    mutationFn: (id: string) => approvalsApi.approve(id),
    onMutate: () => setActionError(null),
    onSuccess: (_approval, id) => {
      setActionError(null);
      queryClient.invalidateQueries({ queryKey: queryKeys.approvals.list(selectedCompanyId!) });
      navigate(`/approvals/${id}?resolved=approved`);
    },
    onError: (err, id) => {
      setActionError({ id, message: describeError(err, { action: "approve this request" }).body });
    },
  });

  const rejectMutation = useMutation({
    mutationFn: (id: string) => approvalsApi.reject(id),
    onMutate: () => setActionError(null),
    onSuccess: () => {
      setActionError(null);
      queryClient.invalidateQueries({ queryKey: queryKeys.approvals.list(selectedCompanyId!) });
    },
    onError: (err, id) => {
      setActionError({ id, message: describeError(err, { action: "reject this request" }).body });
    },
  });

  const filtered = (data ?? [])
    .filter(
      (a) => statusFilter === "all" || a.status === "pending" || a.status === "revision_requested",
    )
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  const pendingCount = (data ?? []).filter(
    (a) => a.status === "pending" || a.status === "revision_requested",
  ).length;

  if (!selectedCompanyId) {
    return <p className="text-sm text-muted-foreground">Select an organization first.</p>;
  }

  // Keep loaded approvals on screen through a failed refetch; only a real
  // failure, or an outage before the first load, replaces the page.
  if (!isQueryViewSettled(approvalsView.kind)) {
    return <PageSkeleton variant="approvals" />;
  }
  if (approvalsView.kind === "error") {
    return (
      <QueryErrorState
        size="page"
        error={approvalsView.error}
        action="load approvals"
        onRetry={approvalsView.retry}
        retrying={approvalsView.isFetching}
      />
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <Tabs value={statusFilter} onValueChange={(v) => navigate(`/approvals/${v}`)}>
          <PageTabBar
            value={statusFilter}
            onValueChange={(v) => navigate(`/approvals/${v}`)}
            items={[
              { value: "pending", label: <>Pending{pendingCount > 0 && (
                <Badge variant="ghost" className={cn(
                  "ml-1.5 px-1.5 text-(length:--text-nano)",
                  uiStyle("bg-yellow-500/20 text-yellow-500", "bg-warning-surface text-warning")
                )}>
                  {pendingCount}
                </Badge>
              )}</> },
              { value: "all", label: "All" },
            ]}
          />
        </Tabs>
      </div>

      {filtered.length === 0 && (
        <div className="flex flex-col items-center justify-center py-16 text-center">
          <ShieldCheck className="h-8 w-8 text-muted-foreground/30 mb-3" />
          <p className="text-sm text-muted-foreground">
            {statusFilter === "pending" ? "No pending approvals." : "No approvals yet."}
          </p>
        </div>
      )}

      {filtered.length > 0 && (
        <div className="grid gap-3">
          {filtered.map((approval) => (
            <ApprovalCard
              key={approval.id}
              approval={approval}
              requesterAgent={approval.requestedByAgentId ? (agents ?? []).find((a) => a.id === approval.requestedByAgentId) ?? null : null}
              onApprove={() => approveMutation.mutate(approval.id)}
              onReject={() => rejectMutation.mutate(approval.id)}
              detailLink={`/approvals/${approval.id}`}
              isPending={approveMutation.isPending || rejectMutation.isPending}
              actionError={actionError?.id === approval.id ? actionError.message : null}
              pendingAction={
                approveMutation.isPending ? "approve" : rejectMutation.isPending ? "reject" : null
              }
            />
          ))}
        </div>
      )}
    </div>
  );
}
