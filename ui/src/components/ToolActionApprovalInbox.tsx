import { useMemo, useState } from "react";
import {
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Loader2,
  XCircle,
} from "lucide-react";
import {
  extractToolActionApprovalMetadata,
  type Approval,
  type ToolActionApprovalMetadata,
} from "@paperclipai/shared";
import { uiStyle } from "@/lib/ui-refresh";
import { cn } from "@/lib/utils";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { timeAgo } from "@/lib/timeAgo";
import { Link } from "@/lib/router";
import { ACTIONABLE_APPROVAL_STATUSES, type InboxWorkItem } from "@/lib/inbox";
import { AppLogo } from "@/pages/apps/AppLogo";
import { ToolActionRiskPill } from "@/components/ToolActionApprovalCard";
import { Button, buttonVariants } from "@/components/ui/button";

export interface ToolActionApprovalBatchEntry {
  kind: "tool_action_batch";
  batchKey: string;
  timestamp: number;
  approvals: Approval[];
  meta: ToolActionApprovalMetadata;
  /** Nav index of the first approval in this batch so keyboard selection stays aligned. */
  firstNavIndex: number;
}

export type InboxDisplayWorkEntry =
  | {
      kind: "single";
      item: InboxWorkItem;
      navIndex: number;
    }
  | ToolActionApprovalBatchEntry;

/**
 * Group ≥2 actionable `tool_gateway` approvals sharing `(task, app, action)`
 * (via `meta.batchKey`) into a single collapsible Batch Decision Card,
 * positioned at the most recent item in the group.
 */
export function groupInboxItemsWithToolActionBatches(
  items: InboxWorkItem[],
  startNavIndex = 0,
): InboxDisplayWorkEntry[] {
  const countsByBatchKey = new Map<string, number>();
  const metaByApprovalId = new Map<string, ToolActionApprovalMetadata>();

  for (const item of items) {
    if (item.kind !== "approval") continue;
    if (!ACTIONABLE_APPROVAL_STATUSES.has(item.approval.status)) continue;
    const meta = extractToolActionApprovalMetadata(item.approval.payload);
    if (!meta) continue;
    metaByApprovalId.set(item.approval.id, meta);
    countsByBatchKey.set(meta.batchKey, (countsByBatchKey.get(meta.batchKey) ?? 0) + 1);
  }

  const batchByKey = new Map<string, ToolActionApprovalBatchEntry>();
  const entries: InboxDisplayWorkEntry[] = [];

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const navIndex = startNavIndex + i;
    if (item.kind === "approval") {
      const meta = metaByApprovalId.get(item.approval.id);
      if (meta && (countsByBatchKey.get(meta.batchKey) ?? 0) >= 2) {
        const existing = batchByKey.get(meta.batchKey);
        if (existing) {
          existing.approvals.push(item.approval);
        } else {
          const entry: ToolActionApprovalBatchEntry = {
            kind: "tool_action_batch",
            batchKey: meta.batchKey,
            timestamp: item.timestamp,
            approvals: [item.approval],
            meta,
            firstNavIndex: navIndex,
          };
          batchByKey.set(meta.batchKey, entry);
          entries.push(entry);
        }
        continue;
      }
    }

    entries.push({
      kind: "single",
      item,
      navIndex,
    });
  }

  return entries;
}

export function ToolActionApprovalInboxRow({
  approval,
  requesterName,
  onApprove,
  onReject,
  isPending,
  unreadSlot,
  archiveButton,
  selected = false,
  className,
}: {
  approval: Approval;
  requesterName: string | null;
  onApprove: () => void;
  onReject: () => void;
  isPending: boolean;
  unreadSlot?: React.ReactNode;
  archiveButton?: React.ReactNode;
  selected?: boolean;
  className?: string;
}) {
  const meta = extractToolActionApprovalMetadata(approval.payload);
  if (!meta) return null;

  const isActionable = ACTIONABLE_APPROVAL_STATUSES.has(approval.status);
  const allowInlineApprove = isActionable && meta.riskTier === "reversible";
  const requireDetailReview = isActionable && meta.riskTier !== "reversible";

  return (
    <div className={cn("group py-2.5 pl-4 pr-2 sm:py-2.5", className)}>
      <div className="flex items-start gap-2 sm:items-center">
        {unreadSlot}
        <Link
          to={`/approvals/${approval.id}`}
          className={cn(
            "flex min-w-0 flex-1 items-start gap-2.5 no-underline text-inherit transition-colors",
            selected ? "hover:bg-transparent" : "hover:bg-accent/50",
          )}
        >
          <AppLogo
            name={meta.appDisplayName}
            brandKey={meta.appKey}
            size={28}
            compact
            className="mt-0.5 shrink-0"
          />
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center gap-1.5">
              <span className="text-sm font-medium text-foreground">
                {meta.actionDisplayName}
              </span>
              {meta.targetLabel && (
                <>
                  <span className="text-xs text-muted-foreground" aria-hidden="true">→</span>
                  <span
                    className={cn(
                      "truncate text-sm font-medium text-foreground/90 max-w-md",
                      ANALYTICS_MASK_CLASS,
                    )}
                  >
                    {meta.targetLabel}
                  </span>
                </>
              )}
              <ToolActionRiskPill riskTier={meta.riskTier} compact />
            </span>

            {meta.rationale && (
              <span
                className={cn(
                  "mt-0.5 block truncate text-xs text-muted-foreground",
                  ANALYTICS_MASK_CLASS,
                )}
              >
                {meta.rationale}
              </span>
            )}

            <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
              <span>{meta.appDisplayName}</span>
              {meta.targetSecondary && (
                <span className={cn("truncate max-w-xs", ANALYTICS_MASK_CLASS)}>
                  {meta.targetSecondary}
                </span>
              )}
              {meta.issueIdentifier && (
                <span className="font-mono text-(length:--text-micro)">{meta.issueIdentifier}</span>
              )}
              {requesterName && <span>requested by {requesterName}</span>}
              <span>{timeAgo(approval.updatedAt)}</span>
            </span>
          </span>
        </Link>

        {(archiveButton || allowInlineApprove || requireDetailReview) && (
          <div className="hidden shrink-0 items-center gap-2 sm:flex">
            {archiveButton}
            {allowInlineApprove && (
              <>
                <Button
                  size="sm"
                  className={cn(
                    "h-8 min-w-(--sz-64px) justify-center px-3",
                    uiStyle("bg-green-700 text-white hover:bg-green-600", ""),
                  )}
                  onClick={onApprove}
                  disabled={isPending}
                >
                  Approve
                </Button>
                <Button
                  variant="destructive"
                  size="sm"
                  className="h-8 min-w-(--sz-64px) justify-center px-3"
                  onClick={onReject}
                  disabled={isPending}
                >
                  Reject
                </Button>
              </>
            )}
            {requireDetailReview && (
              <Link
                to={`/approvals/${approval.id}`}
                className={cn(
                  buttonVariants({ variant: "outline", size: "sm" }),
                  "h-8 gap-1 px-3 text-xs",
                )}
              >
                <span>Review</span>
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </Link>
            )}
          </div>
        )}
      </div>

      {(allowInlineApprove || requireDetailReview) && (
        <div className="mt-2 flex items-center gap-2 pl-9 sm:hidden">
          {allowInlineApprove && (
            <>
              <Button
                size="sm"
                className={cn(
                  "h-8 px-3",
                  uiStyle("bg-green-700 text-white hover:bg-green-600", ""),
                )}
                onClick={onApprove}
                disabled={isPending}
              >
                Approve
              </Button>
              <Button
                variant="destructive"
                size="sm"
                className="h-8 px-3"
                onClick={onReject}
                disabled={isPending}
              >
                Reject
              </Button>
            </>
          )}
          {requireDetailReview && (
            <Link
              to={`/approvals/${approval.id}`}
              className={cn(
                buttonVariants({ variant: "outline", size: "sm" }),
                "h-8 gap-1 px-3 text-xs",
              )}
            >
              <span>Review</span>
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          )}
        </div>
      )}
    </div>
  );
}

type BatchItemResolutionState =
  | { status: "idle" }
  | { status: "working"; action: "approve" | "reject" }
  | { status: "approved" }
  | { status: "rejected" }
  | { status: "error"; message: string };

export function ToolActionApprovalBatchCard({
  batch,
  requesterName,
  onApproveApproval,
  onRejectApproval,
  selected = false,
}: {
  batch: ToolActionApprovalBatchEntry;
  requesterName: string | null;
  onApproveApproval: (approvalId: string) => Promise<void>;
  onRejectApproval: (approvalId: string) => Promise<void>;
  selected?: boolean;
}) {
  const [expanded, setExpanded] = useState(true);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    () => new Set(batch.approvals.map((approval) => approval.id)),
  );
  const [itemStates, setItemStates] = useState<Record<string, BatchItemResolutionState>>({});
  const [runningBatchAction, setRunningBatchAction] = useState<"approve" | "reject" | null>(null);

  const itemsWithMeta = useMemo(
    () =>
      batch.approvals.map((approval) => ({
        approval,
        meta: extractToolActionApprovalMetadata(approval.payload),
      })),
    [batch.approvals],
  );

  // Batch is bulk-approvable ONLY when every item in the group is reversible.
  const isReversibleBatch = useMemo(
    () => itemsWithMeta.every((entry) => entry.meta?.riskTier === "reversible"),
    [itemsWithMeta],
  );

  const unresolvedIds = useMemo(
    () =>
      batch.approvals
        .filter((approval) => {
          const state = itemStates[approval.id];
          return !state || state.status === "idle" || state.status === "error";
        })
        .map((approval) => approval.id),
    [batch.approvals, itemStates],
  );

  const activeSelectedIds = useMemo(
    () => unresolvedIds.filter((id) => selectedIds.has(id)),
    [unresolvedIds, selectedIds],
  );

  const allUnresolvedSelected =
    unresolvedIds.length > 0 && activeSelectedIds.length === unresolvedIds.length;

  const toggleAll = () => {
    if (allUnresolvedSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(unresolvedIds));
    }
  };

  const toggleItem = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const runBatchResolution = async (action: "approve" | "reject") => {
    if (action === "approve" && !isReversibleBatch) return;
    if (activeSelectedIds.length === 0 || runningBatchAction) return;

    setRunningBatchAction(action);
    try {
      for (const id of activeSelectedIds) {
        setItemStates((prev) => ({
          ...prev,
          [id]: { status: "working", action },
        }));
        try {
          if (action === "approve") {
            await onApproveApproval(id);
            setItemStates((prev) => ({ ...prev, [id]: { status: "approved" } }));
          } else {
            await onRejectApproval(id);
            setItemStates((prev) => ({ ...prev, [id]: { status: "rejected" } }));
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : `Failed to ${action}`;
          setItemStates((prev) => ({
            ...prev,
            [id]: { status: "error", message },
          }));
        }
      }
    } finally {
      setRunningBatchAction(null);
    }
  };

  const count = batch.approvals.length;
  const approveButtonLabel =
    activeSelectedIds.length === unresolvedIds.length
      ? `Approve all ${activeSelectedIds.length}`
      : `Approve ${activeSelectedIds.length} selected`;

  return (
    <div
      data-testid="tool-action-batch-card"
      data-batch-key={batch.batchKey}
      className={cn(
        "mx-3 my-2 rounded-lg border border-border bg-card/80 transition-colors",
        selected && "ring-1 ring-ring",
      )}
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <button
            type="button"
            onClick={() => setExpanded((value) => !value)}
            aria-expanded={expanded}
            aria-label={expanded ? "Collapse batch approvals" : "Expand batch approvals"}
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded hover:bg-muted text-muted-foreground"
          >
            {expanded ? (
              <ChevronDown className="h-4 w-4" />
            ) : (
              <ChevronRight className="h-4 w-4" />
            )}
          </button>
          <AppLogo
            name={batch.meta.appDisplayName}
            brandKey={batch.meta.appKey}
            size={24}
            compact
            className="shrink-0"
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-sm font-semibold text-foreground">
                {batch.meta.actionDisplayName}
              </span>
              <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-(length:--text-micro) font-semibold text-foreground">
                {count} pending
              </span>
              <ToolActionRiskPill riskTier={batch.meta.riskTier} compact />
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
              <span>{batch.meta.appDisplayName}</span>
              {requesterName && <span>· {requesterName}</span>}
              {batch.meta.issueIdentifier && (
                <Link
                  to={`/issues/${batch.meta.issueIdentifier}`}
                  className="font-mono text-(length:--text-micro) hover:underline"
                >
                  {batch.meta.issueIdentifier}
                </Link>
              )}
              <span>· {timeAgo(new Date(batch.timestamp))}</span>
            </div>
          </div>
        </div>
      </div>

      {/* Collapsible item list */}
      {expanded && (
        <div className="border-t border-border/60">
          {isReversibleBatch && unresolvedIds.length > 0 && (
            <div className="flex items-center justify-between border-b border-border/40 bg-muted/25 px-3.5 py-1.5 text-xs text-muted-foreground">
              <label className="inline-flex items-center gap-2 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={allUnresolvedSelected}
                  onChange={toggleAll}
                  disabled={runningBatchAction !== null}
                  className="h-3.5 w-3.5 rounded border-border accent-primary"
                />
                <span>
                  {activeSelectedIds.length} of {unresolvedIds.length} selected
                </span>
              </label>
            </div>
          )}

          <ul className="divide-y divide-border/50">
            {itemsWithMeta.map(({ approval, meta }) => {
              const itemState = itemStates[approval.id] ?? { status: "idle" };
              const isChecked = selectedIds.has(approval.id);
              const isDone =
                itemState.status === "approved" || itemState.status === "rejected";

              return (
                <li
                  key={approval.id}
                  className={cn(
                    "flex items-start justify-between gap-3 px-3.5 py-2.5 text-xs transition-colors",
                    isDone && "opacity-60",
                  )}
                >
                  <div className="flex min-w-0 flex-1 items-start gap-2.5">
                    {isReversibleBatch && (
                      <input
                        type="checkbox"
                        checked={isChecked && !isDone}
                        onChange={() => toggleItem(approval.id)}
                        disabled={isDone || runningBatchAction !== null}
                        aria-label={`Select ${meta?.targetLabel ?? approval.id}`}
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded border-border accent-primary"
                      />
                    )}
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Link
                          to={`/approvals/${approval.id}`}
                          className={cn(
                            "font-medium text-foreground hover:underline truncate max-w-md",
                            ANALYTICS_MASK_CLASS,
                          )}
                        >
                          {meta?.targetLabel ?? meta?.actionDisplayName ?? "Approval item"}
                        </Link>
                        {meta?.targetSecondary && (
                          <span className={cn("text-muted-foreground truncate max-w-xs", ANALYTICS_MASK_CLASS)}>
                            {meta.targetSecondary}
                          </span>
                        )}
                        {meta?.targetUrl && (
                          <a
                            href={meta.targetUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            aria-label="Open external target"
                            className="text-muted-foreground hover:text-foreground"
                          >
                            <ExternalLink className="h-3 w-3" />
                          </a>
                        )}
                      </div>
                      {meta?.rationale && (
                        <p className={cn("text-muted-foreground truncate", ANALYTICS_MASK_CLASS)}>
                          {meta.rationale}
                        </p>
                      )}
                      {itemState.status === "error" && (
                        <p role="alert" className="text-destructive">
                          {itemState.message}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    {itemState.status === "working" && (
                      <span className="inline-flex items-center gap-1 text-muted-foreground">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        <span>{itemState.action === "approve" ? "Approving" : "Rejecting"}…</span>
                      </span>
                    )}
                    {itemState.status === "approved" && (
                      <span className="inline-flex items-center gap-1 text-success font-medium">
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        <span>Approved</span>
                      </span>
                    )}
                    {itemState.status === "rejected" && (
                      <span className="inline-flex items-center gap-1 text-destructive font-medium">
                        <XCircle className="h-3.5 w-3.5" />
                        <span>Rejected</span>
                      </span>
                    )}
                    {!isDone && itemState.status !== "working" && (
                      <Link
                        to={`/approvals/${approval.id}`}
                        className={cn(
                          buttonVariants({ variant: isReversibleBatch ? "ghost" : "outline", size: "sm" }),
                          "h-7 gap-1 px-2 text-xs",
                        )}
                      >
                        <span>{isReversibleBatch ? "Inspect" : "Review"}</span>
                        {!isReversibleBatch && <ArrowRight className="h-3 w-3" aria-hidden="true" />}
                      </Link>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>

          {/* Batch footer */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 bg-muted/20 px-3.5 py-2.5">
            {isReversibleBatch ? (
              <>
                <span className="text-xs text-muted-foreground">
                  Reversible actions — review targets above, then resolve in one step.
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="destructive"
                    onClick={() => void runBatchResolution("reject")}
                    disabled={activeSelectedIds.length === 0 || runningBatchAction !== null}
                  >
                    {runningBatchAction === "reject"
                      ? "Rejecting..."
                      : `Reject ${activeSelectedIds.length} selected`}
                  </Button>
                  <Button
                    size="sm"
                    className={uiStyle("bg-green-700 text-white hover:bg-green-600", "")}
                    onClick={() => void runBatchResolution("approve")}
                    disabled={activeSelectedIds.length === 0 || runningBatchAction !== null}
                  >
                    {runningBatchAction === "approve" ? "Approving..." : approveButtonLabel}
                  </Button>
                </div>
              </>
            ) : (
              <span className="text-xs text-muted-foreground">
                External or destructive actions cannot be bulk-approved. Open each item to review its exact preview before approving.
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
