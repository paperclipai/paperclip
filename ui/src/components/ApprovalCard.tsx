import { useEffect, useRef } from "react";
import { uiRefresh, uiStyle } from "@/lib/ui-refresh";
import { AgentIdentity } from "@/components/AgentIdentity";
import { CheckCircle2, XCircle, Clock } from "lucide-react";
import { Link } from "@/lib/router";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Identity } from "./Identity";
import {
  approvalSubject,
  typeIcon,
  defaultTypeIcon,
  ApprovalPayloadRenderer,
  typeLabel,
} from "./ApprovalPayload";
import { timeAgo } from "../lib/timeAgo";
import { isToolGatewayApprovalPayload, type Approval, type Agent } from "@paperclipai/shared";
import { cn } from "@/lib/utils";
import { Card } from "@/components/ui/card";
import { ToolActionApprovalCard } from "./ToolActionApprovalCard";

function statusIcon(status: string) {
  if (status === "approved") return <CheckCircle2 className={uiStyle("h-3.5 w-3.5 text-green-600 dark:text-green-400", "h-3.5 w-3.5 text-success")} />;
  if (status === "rejected") return <XCircle className={uiStyle("h-3.5 w-3.5 text-red-600 dark:text-red-400", "h-3.5 w-3.5 text-destructive")} />;
  if (status === "revision_requested") return <Clock className={uiStyle("h-3.5 w-3.5 text-amber-600 dark:text-amber-400", "h-3.5 w-3.5 text-warning")} />;
  if (status === "pending") return <Clock className={uiStyle("h-3.5 w-3.5 text-yellow-600 dark:text-yellow-400", "h-3.5 w-3.5 text-warning")} />;
  return null;
}

export function ApprovalCard({
  approval,
  requesterAgent,
  onApprove,
  onReject,
  onOpen,
  detailLink,
  isPending = false,
  pendingAction = null,
  actionError = null,
}: {
  approval: Approval;
  requesterAgent: Agent | null;
  onApprove?: () => void;
  onReject?: () => void;
  onOpen?: () => void;
  detailLink?: string;
  isPending?: boolean;
  pendingAction?: "approve" | "reject" | null;
  actionError?: string | null;
}) {
  const payload = approval.payload as Record<string, unknown> | null;
  if (approval.type === "request_board_approval" && isToolGatewayApprovalPayload(payload)) {
    return (
      <ToolActionApprovalCard
        approval={approval}
        requesterAgent={requesterAgent}
        onApprove={onApprove}
        onReject={onReject}
        onOpen={onOpen}
        detailLink={detailLink}
        isPending={isPending}
        pendingAction={pendingAction}
      />
    );
  }
  const Icon = typeIcon[approval.type] ?? defaultTypeIcon;
  const kindLabel = typeLabel[approval.type] ?? approval.type;
  const subject = approvalSubject(payload);
  const showResolutionButtons =
    Boolean(onApprove && onReject) &&
    approval.type !== "budget_override_required" &&
    (approval.status === "pending" || approval.status === "revision_requested");
  const hasFooter = showResolutionButtons || Boolean(detailLink || onOpen);
  const alertRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    alertRef.current?.focus();
  }, [actionError]);

  return (
    <Card className={uiStyle("block border-border/70 p-4", "block border-border p-4")}>
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex items-start gap-3">
            <div className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full border ${uiStyle("border-border/70 bg-background/80", "border-border bg-background")}`}>
              <Icon className="h-4 w-4 text-muted-foreground" />
            </div>
            <div className="min-w-0 flex-1 space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <Badge
                  variant="outline"
                  className={`${uiStyle("border-border/70", "border-border")} bg-background/70 px-2 py-0.5 text-(length:--text-micro) font-medium uppercase tracking-(--tracking-label) text-muted-foreground`}
                >
                  {kindLabel}
                </Badge>
                {requesterAgent && (
                  <div className="inline-flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                    <span>Requested by</span>
                    <AgentIdentity agent={requesterAgent} size="sm" className="inline-flex" />
                  </div>
                )}
              </div>
              <div className="space-y-1">
                <h3 className="text-base font-semibold leading-6 text-foreground">
                  {subject ?? kindLabel}
                </h3>
                <p className="text-xs leading-5 text-muted-foreground">
                  Approval request created {timeAgo(approval.createdAt)}
                </p>
              </div>
            </div>
          </div>
        </div>
        <div className="shrink-0">
          <div className={`inline-flex items-center gap-1.5 rounded-full border ${uiStyle("border-border/70 bg-background/80", "border-border bg-background")} px-2.5 py-1 text-xs text-muted-foreground`}>
            {statusIcon(approval.status)}
            <span className="capitalize">{approval.status.replace(/_/g, " ")}</span>
          </div>
        </div>
      </div>

      <div className="mt-4 border-t border-border/60 pt-4">
        <ApprovalPayloadRenderer
          type={approval.type}
          payload={approval.payload}
          hidePrimaryTitle={Boolean(subject)}
        />
      </div>

      {approval.decisionNote && (
        <div className={`mt-4 rounded-lg border border-border/60 ${uiStyle("bg-muted/30", "bg-muted")} px-3.5 py-3 text-xs leading-5 text-muted-foreground`}>
          <span className="font-medium text-foreground">Decision note.</span> {approval.decisionNote}
        </div>
      )}

      {hasFooter ? (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-border/60 pt-4">
          <div className="flex flex-wrap items-center gap-2">
            {showResolutionButtons && (
              <>
                <Button
                  size="sm"
                  variant={uiRefresh ? "cta" : "default"}
                  className={uiRefresh ? undefined : "bg-green-700 hover:bg-green-600 text-white"}
                  onClick={onApprove}
                  disabled={isPending}
                >
                  {pendingAction === "approve" ? "Approving..." : "Approve"}
                </Button>
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={onReject}
                  disabled={isPending}
                >
                  {pendingAction === "reject" ? "Rejecting..." : "Reject"}
                </Button>
              </>
            )}
          </div>
          {(detailLink || onOpen) ? (
            detailLink ? (
              <Link
                to={detailLink}
                className={cn(buttonVariants({ variant: "ghost", size: "sm" }), "h-auto px-2 text-xs text-muted-foreground")}
              >
                View details
              </Link>
            ) : (
              <Button variant="ghost" size="sm" className="h-auto px-2 text-xs text-muted-foreground" onClick={onOpen}>
                View details
              </Button>
            )
          ) : null}
        </div>
      ) : null}
      {actionError && (
        <p ref={alertRef} tabIndex={-1} role="alert" className="mt-3 text-sm text-destructive">
          {actionError}
        </p>
      )}
    </Card>
  );
}
