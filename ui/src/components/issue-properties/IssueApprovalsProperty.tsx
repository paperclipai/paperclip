import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@/lib/router";
import { issuesApi } from "../../api/issues";
import { queryKeys } from "../../lib/queryKeys";
import { approvalSubject, typeLabel } from "../ApprovalPayload";
import { Button } from "../ui/button";
import { PropertyRow } from "./primitives";

const PREVIEW_COUNT = 5;

export function IssueApprovalsProperty({ issueId, companyId, companyPrefix }: {
  issueId: string;
  companyId: string | null;
  companyPrefix?: string;
}) {
  const [expandedFor, setExpandedFor] = useState<string | null>(null);
  const query = useQuery({
    queryKey: queryKeys.issues.approvals(issueId),
    queryFn: () => issuesApi.listApprovals(issueId),
    enabled: Boolean(issueId && companyId),
    staleTime: 30_000,
    retry: false,
  });
  const approvals = (query.data ?? []).filter((approval) => approval.companyId === companyId).sort((a, b) => {
    const waiting = (status: string) => status === "pending" || status === "revision_requested";
    return Number(waiting(b.status)) - Number(waiting(a.status))
      || new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  });
  const expanded = expandedFor === issueId;
  const visible = expanded ? approvals : approvals.slice(0, PREVIEW_COUNT);
  return (
    <PropertyRow label="Approvals" wrap>
      {query.isPending && companyId ? <span role="status" className="text-xs text-muted-foreground">Loading approvals...</span> : null}
      {query.isError ? <div role="alert" className="space-y-1 text-xs text-muted-foreground">
        <span>Approvals could not be loaded.</span>
        <Button variant="ghost" size="sm" onClick={() => { void query.refetch(); }}>Retry approvals</Button>
      </div> : null}
      {!query.isPending && !query.isError && approvals.length === 0 ? <span className="text-sm text-muted-foreground">None</span> : null}
      {visible.map((approval) => (
        <Link key={approval.id} to={`${companyPrefix ? `/${companyPrefix}` : ""}/approvals/${approval.id}`} className="flex w-full min-w-0 items-start justify-between gap-2 text-sm hover:underline" title={approvalSubject(approval.payload) ?? undefined}>
          <span className="min-w-0 break-words">{approvalSubject(approval.payload) ?? typeLabel[approval.type] ?? "Approval"}</span>
          <span className="shrink-0 text-xs capitalize text-muted-foreground">{approval.status.replace(/_/g, " ")}</span>
        </Link>
      ))}
      {approvals.length > PREVIEW_COUNT ? <Button variant="ghost" size="sm" onClick={() => setExpandedFor(expanded ? null : issueId)}>
        {expanded ? "Show fewer approvals" : `Show ${approvals.length - PREVIEW_COUNT} more approval${approvals.length - PREVIEW_COUNT === 1 ? "" : "s"}`}
      </Button> : null}
    </PropertyRow>
  );
}
