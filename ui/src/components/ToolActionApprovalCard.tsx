import { useState } from "react";
import {
  CheckCircle2,
  ChevronRight,
  Clock,
  ExternalLink,
  Globe,
  RotateCcw,
  ShieldAlert,
  XCircle,
} from "lucide-react";
import {
  extractToolActionApprovalMetadata,
  hasRichToolActionInspectorContent,
  type Agent,
  type Approval,
  type Issue,
  type ToolActionApprovalMetadata,
  type ToolActionApprovalRiskTier,
} from "@paperclipai/shared";
import { uiRefresh, uiStyle } from "@/lib/ui-refresh";
import { cn } from "@/lib/utils";
import { ANALYTICS_MASK_CLASS, ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { timeAgo } from "@/lib/timeAgo";
import { Link } from "@/lib/router";
import { AgentIdentity } from "@/components/AgentIdentity";
import { MarkdownBody } from "@/components/MarkdownBody";
import { AppLogo } from "@/pages/apps/AppLogo";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card } from "@/components/ui/card";

export function ToolActionRiskPill({
  riskTier,
  compact = false,
  className,
}: {
  riskTier: ToolActionApprovalRiskTier;
  compact?: boolean;
  className?: string;
}) {
  if (riskTier === "destructive") {
    return (
      <Badge
        variant="outline"
        className={cn(
          "inline-flex items-center gap-1 font-medium",
          compact ? "px-1.5 py-0 text-(length:--text-micro)" : "px-2 py-0.5 text-xs",
          uiStyle(
            "border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300",
            "border-destructive/30 bg-danger-surface text-destructive",
          ),
          className,
        )}
      >
        <ShieldAlert className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span>Destructive · Permanent</span>
      </Badge>
    );
  }

  if (riskTier === "external_public") {
    return (
      <Badge
        variant="outline"
        className={cn(
          "inline-flex items-center gap-1 font-medium",
          compact ? "px-1.5 py-0 text-(length:--text-micro)" : "px-2 py-0.5 text-xs",
          uiStyle(
            "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
            "border-warning/30 bg-warning-surface text-warning",
          ),
          className,
        )}
      >
        <Globe className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span>External · Public</span>
      </Badge>
    );
  }

  return (
    <Badge
      variant="outline"
      className={cn(
        "inline-flex items-center gap-1 font-medium",
        compact ? "px-1.5 py-0 text-(length:--text-micro)" : "px-2 py-0.5 text-xs",
        "border-border bg-muted/60 text-muted-foreground",
        className,
      )}
    >
      <RotateCcw className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span>Reversible</span>
    </Badge>
  );
}

function approvalStatusPill(status: string) {
  const icon =
    status === "approved" ? (
      <CheckCircle2 className={uiStyle("h-3.5 w-3.5 text-green-600 dark:text-green-400", "h-3.5 w-3.5 text-success")} />
    ) : status === "rejected" ? (
      <XCircle className={uiStyle("h-3.5 w-3.5 text-red-600 dark:text-red-400", "h-3.5 w-3.5 text-destructive")} />
    ) : (
      <Clock className={uiStyle("h-3.5 w-3.5 text-amber-600 dark:text-amber-400", "h-3.5 w-3.5 text-warning")} />
    );

  return (
    <div
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs text-muted-foreground",
        uiStyle("border-border/70 bg-background/80", "border-border bg-background"),
      )}
    >
      {icon}
      <span className="capitalize">{status.replace(/_/g, " ")}</span>
    </div>
  );
}

function StructuredParametersTable({
  meta,
}: {
  meta: ToolActionApprovalMetadata;
}) {
  if (meta.parameters.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        No additional parameters were recorded for this action.
      </p>
    );
  }

  return (
    <dl className="divide-y divide-border/50 text-xs">
      {meta.parameters.map((param) => (
        <div
          key={`${param.rawKey}-${param.label}`}
          className="grid grid-cols-1 gap-1 py-2 first:pt-0 last:pb-0 sm:grid-cols-12 sm:gap-3"
        >
          <dt className="font-medium text-muted-foreground sm:col-span-4">{param.label}</dt>
          <dd
            className={cn(
              "min-w-0 break-words text-foreground sm:col-span-8",
              param.isContentBlock ? "whitespace-pre-wrap" : "",
              ANALYTICS_MASK_CLASS,
            )}
          >
            {param.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function DiffFieldsTable({ meta }: { meta: ToolActionApprovalMetadata }) {
  return (
    <div className="space-y-2 text-xs">
      {meta.diffFields.map((diff) => (
        <div
          key={diff.rawKey}
          className="rounded-md border border-border/60 bg-background/70 p-2.5 space-y-1.5"
        >
          <p className="font-medium text-foreground">{diff.label}</p>
          <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
            <div className="rounded bg-danger-surface/60 px-2 py-1 font-mono text-(length:--text-micro) text-destructive break-all">
              <span className="mr-1.5 select-none opacity-70">-</span>
              <span className={ANALYTICS_MASK_CLASS}>{diff.before ?? "—"}</span>
            </div>
            <div className="rounded bg-success-surface/60 px-2 py-1 font-mono text-(length:--text-micro) text-success break-all">
              <span className="mr-1.5 select-none opacity-70">+</span>
              <span className={ANALYTICS_MASK_CLASS}>{diff.after ?? "—"}</span>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

function TechnicalDisclosure({
  approval,
  meta,
}: {
  approval: Approval;
  meta: ToolActionApprovalMetadata;
}) {
  const [open, setOpen] = useState(false);

  return (
    <div className="pt-1">
      <button
        type="button"
        className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
      >
        <ChevronRight className={cn("h-3.5 w-3.5 transition-transform", open && "rotate-90")} />
        <span>Inspect raw request</span>
      </button>
      {open && (
        <div className="mt-2 space-y-2 rounded-lg border border-border/60 bg-muted/40 p-3">
          <dl className="grid grid-cols-1 gap-1.5 text-(length:--text-micro) sm:grid-cols-2">
            <div>
              <dt className="text-muted-foreground">Tool identifier</dt>
              <dd className="font-mono text-foreground break-all">{meta.toolSlug}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Approval ID</dt>
              <dd className="font-mono text-foreground break-all">{approval.id}</dd>
            </div>
            {meta.invocationId && (
              <div>
                <dt className="text-muted-foreground">Invocation ID</dt>
                <dd className="font-mono text-foreground break-all">{meta.invocationId}</dd>
              </div>
            )}
            {meta.argumentsHash && (
              <div>
                <dt className="text-muted-foreground">Arguments hash</dt>
                <dd className="font-mono text-foreground break-all">{meta.argumentsHash}</dd>
              </div>
            )}
          </dl>
          <pre
            className={cn(
              "max-h-64 overflow-auto rounded-md bg-background/80 p-2.5 font-mono text-(length:--text-micro) text-muted-foreground",
              ANALYTICS_MASK_CLASS,
            )}
          >
            {JSON.stringify(approval.payload, null, 2)}
          </pre>
        </div>
      )}
    </div>
  );
}

function LinkedTasksStrip({
  linkedIssues,
  meta,
}: {
  linkedIssues?: Issue[];
  meta: ToolActionApprovalMetadata;
}) {
  if (linkedIssues && linkedIssues.length > 0) {
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        {linkedIssues.map((issue) => (
          <Link
            key={issue.id}
            to={`/issues/${issue.identifier ?? issue.id}`}
            className="inline-flex items-center gap-1.5 rounded-md border border-border/70 bg-background/70 px-2 py-1 text-xs hover:bg-accent/30 transition-colors"
          >
            <span className="font-mono text-muted-foreground">
              {issue.identifier ?? issue.id.slice(0, 8)}
            </span>
            <span className={cn("max-w-52 truncate text-foreground", ANALYTICS_WORK_CONTENT_CLASS)}>
              {issue.title}
            </span>
          </Link>
        ))}
      </div>
    );
  }

  if (meta.issueIdentifier || meta.issueId) {
    return (
      <Link
        to={`/issues/${meta.issueIdentifier ?? meta.issueId}`}
        className="inline-flex items-center gap-1.5 rounded-md border border-border/70 bg-background/70 px-2 py-1 text-xs hover:bg-accent/30 transition-colors"
      >
        <span className="font-mono text-muted-foreground">
          {meta.issueIdentifier ?? meta.issueId?.slice(0, 8)}
        </span>
        {meta.issueTitle && (
          <span className={cn("max-w-52 truncate text-foreground", ANALYTICS_WORK_CONTENT_CLASS)}>
            {meta.issueTitle}
          </span>
        )}
      </Link>
    );
  }

  return null;
}

export interface ToolActionApprovalCardProps {
  approval: Approval;
  requesterAgent?: Agent | { id: string; name: string } | null;
  linkedIssues?: Issue[];
  onApprove?: () => void;
  onReject?: () => void;
  onRequestRevision?: () => void;
  onResubmit?: () => void;
  onOpen?: () => void;
  detailLink?: string;
  isPending?: boolean;
  pendingAction?: "approve" | "reject" | "revision" | "resubmit" | null;
  error?: string | null;
  /** Enable Direction B split inspector on wide desktop when rich payload/diff is present. */
  allowSplitInspector?: boolean;
}

/**
 * Shared humanized card for `tool_gateway` approvals.
 *
 * - Default: **Direction A** (Compact Scannable Card) across all 3 risk tiers.
 * - Wide desktop (`lg:`) Detail when `allowSplitInspector` is true and the
 *   payload contains rich outbound content or a multi-field config diff:
 *   upgrades to **Direction B** (Split Summary + Payload/Diff Inspector with
 *   `Preview | Parameters | Raw JSON` tabs), collapsing cleanly to Direction A
 *   on narrower viewports.
 */
export function ToolActionApprovalCard({
  approval,
  requesterAgent,
  linkedIssues,
  onApprove,
  onReject,
  onRequestRevision,
  onResubmit,
  onOpen,
  detailLink,
  isPending = false,
  pendingAction = null,
  error = null,
  allowSplitInspector = false,
}: ToolActionApprovalCardProps) {
  const meta = extractToolActionApprovalMetadata(approval.payload);
  const [inspectorTab, setInspectorTab] = useState<"preview" | "parameters" | "raw">("preview");

  if (!meta) return null;

  const isActionable = approval.status === "pending" || approval.status === "revision_requested";
  const showResolutionButtons = Boolean(onApprove && onReject) && isActionable;
  const useSplitLayout = allowSplitInspector && hasRichToolActionInspectorContent(meta);

  const actionBar = (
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
      {approval.status === "pending" && onRequestRevision && (
        <Button
          size="sm"
          variant="outline"
          onClick={onRequestRevision}
          disabled={isPending}
        >
          {pendingAction === "revision" ? "Requesting..." : "Request revision"}
        </Button>
      )}
      {approval.status === "revision_requested" && onResubmit && (
        <Button
          size="sm"
          variant="outline"
          onClick={onResubmit}
          disabled={isPending}
        >
          {pendingAction === "resubmit" ? "Resubmitting..." : "Mark resubmitted"}
        </Button>
      )}
    </div>
  );

  const provenanceHeader = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-2 min-w-0">
        <AppLogo name={meta.appDisplayName} brandKey={meta.appKey} size={24} compact />
        <span className="text-xs font-medium text-foreground">{meta.appDisplayName}</span>
        {requesterAgent && (
          <>
            <span className="text-xs text-muted-foreground/60" aria-hidden="true">·</span>
            <AgentIdentity agent={requesterAgent} size="sm" className="inline-flex" />
          </>
        )}
        <ToolActionRiskPill riskTier={meta.riskTier} compact />
      </div>
      <div className="flex items-center gap-2 shrink-0">
        <span className="text-xs text-muted-foreground">{timeAgo(approval.createdAt)}</span>
        {approvalStatusPill(approval.status)}
      </div>
    </div>
  );

  const heroTargetBlock = (
    <div className="space-y-1">
      <h2 className="text-base font-semibold leading-6 text-foreground">
        {meta.actionDisplayName}
      </h2>
      {(meta.targetLabel || meta.targetSecondary) && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
          {meta.targetLabel && (
            meta.targetUrl ? (
              <a
                href={meta.targetUrl}
                target="_blank"
                rel="noopener noreferrer"
                className={cn(
                  "inline-flex items-center gap-1 font-medium text-foreground hover:underline",
                  ANALYTICS_MASK_CLASS,
                )}
              >
                <span>{meta.targetLabel}</span>
                <ExternalLink className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              </a>
            ) : (
              <span className={cn("font-medium text-foreground", ANALYTICS_MASK_CLASS)}>
                {meta.targetLabel}
              </span>
            )
          )}
          {meta.targetSecondary && (
            <span className={cn("text-xs text-muted-foreground", ANALYTICS_MASK_CLASS)}>
              {meta.targetSecondary}
            </span>
          )}
        </div>
      )}
    </div>
  );

  const rationaleBlock = meta.rationale ? (
    <div className="rounded-lg border border-border/60 bg-muted/35 px-3 py-2 text-xs leading-5 text-foreground/90">
      <span className="font-medium text-muted-foreground mr-1.5">Why:</span>
      <span className={ANALYTICS_MASK_CLASS}>{meta.rationale}</span>
    </div>
  ) : null;

  const impactCallout =
    meta.riskTier !== "reversible" ? (
      <p
        className={cn(
          "text-xs leading-5",
          meta.riskTier === "destructive"
            ? uiStyle("text-red-700 dark:text-red-300", "text-destructive")
            : uiStyle("text-amber-700 dark:text-amber-300", "text-warning"),
        )}
      >
        {meta.impactSummary}
      </p>
    ) : null;

  if (useSplitLayout) {
    return (
      <Card
        data-layout="tool-action-split"
        className={cn(
          "block overflow-hidden border-border p-0",
          uiStyle("border-border/70", "border-border"),
        )}
      >
        <div className="grid grid-cols-1 lg:grid-cols-12">
          {/* Left Column (42%): Intent & Decision */}
          <div className="flex flex-col justify-between gap-4 p-5 lg:col-span-5 lg:border-r lg:border-border/70">
            <div className="space-y-3.5">
              {provenanceHeader}
              {heroTargetBlock}
              {rationaleBlock}
              {impactCallout}
              <LinkedTasksStrip linkedIssues={linkedIssues} meta={meta} />
              {approval.decisionNote && (
                <div className="rounded-lg border border-border/60 bg-muted/40 px-3 py-2 text-xs leading-5 text-muted-foreground">
                  <span className="font-medium text-foreground">Decision note:</span>{" "}
                  {approval.decisionNote}
                </div>
              )}
              {error && (
                <p role="alert" className="text-xs text-destructive">
                  {error}
                </p>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-4">
              {actionBar}
            </div>
          </div>

          {/* Right Column (58%): Exact Payload / Diff Inspector */}
          <div className="flex flex-col bg-muted/20 p-5 lg:col-span-7">
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-border/60">
              <div
                role="tablist"
                aria-label="Action payload inspector"
                className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-background/80 p-0.5"
              >
                {(
                  [
                    { id: "preview", label: meta.diffFields.length > 0 ? "Diff" : "Preview" },
                    { id: "parameters", label: "Parameters" },
                    { id: "raw", label: "Raw JSON" },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={inspectorTab === tab.id}
                    onClick={() => setInspectorTab(tab.id)}
                    className={cn(
                      "rounded px-2.5 py-1 text-xs font-medium transition-colors",
                      inspectorTab === tab.id
                        ? "bg-selected text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
              <span className="font-mono text-(length:--text-micro) text-muted-foreground">
                {meta.appDisplayName}
              </span>
            </div>

            <div className="mt-3.5 flex-1">
              {inspectorTab === "preview" && (
                <div className="space-y-3">
                  {meta.diffFields.length > 0 ? (
                    <DiffFieldsTable meta={meta} />
                  ) : meta.contentPreview ? (
                    <div className="rounded-lg border border-border/70 bg-background p-3.5 space-y-2">
                      <p className="text-(length:--text-micro) font-medium uppercase tracking-(--tracking-label) text-muted-foreground">
                        {meta.contentPreview.label}
                      </p>
                      <MarkdownBody className={cn("text-sm leading-6 text-foreground", ANALYTICS_MASK_CLASS)}>
                        {meta.contentPreview.value}
                      </MarkdownBody>
                    </div>
                  ) : meta.previewMarkdown ? (
                    <div className="rounded-lg border border-border/70 bg-background p-3.5">
                      <MarkdownBody className={cn("text-sm leading-6 text-foreground", ANALYTICS_MASK_CLASS)}>
                        {meta.previewMarkdown}
                      </MarkdownBody>
                    </div>
                  ) : (
                    <div className="rounded-lg border border-border/70 bg-background p-3.5">
                      <StructuredParametersTable meta={meta} />
                    </div>
                  )}

                  {meta.contentPreview && meta.parameters.filter((p) => !p.isContentBlock).length > 0 && (
                    <div className="rounded-lg border border-border/60 bg-background/70 p-3">
                      <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
                        {meta.parameters
                          .filter((p) => !p.isContentBlock && p.value !== meta.contentPreview?.value)
                          .map((param) => (
                            <div key={param.rawKey} className="min-w-0">
                              <dt className="text-muted-foreground">{param.label}</dt>
                              <dd className={cn("truncate font-medium text-foreground", ANALYTICS_MASK_CLASS)}>
                                {param.value}
                              </dd>
                            </div>
                          ))}
                      </dl>
                    </div>
                  )}
                </div>
              )}

              {inspectorTab === "parameters" && (
                <div className="rounded-lg border border-border/70 bg-background p-3.5">
                  <StructuredParametersTable meta={meta} />
                </div>
              )}

              {inspectorTab === "raw" && (
                <div className="space-y-2.5">
                  <dl className="grid grid-cols-1 gap-1.5 rounded-lg border border-border/60 bg-background p-3 text-(length:--text-micro) sm:grid-cols-2">
                    <div>
                      <dt className="text-muted-foreground">Tool identifier</dt>
                      <dd className="font-mono text-foreground break-all">{meta.toolSlug}</dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">Approval ID</dt>
                      <dd className="font-mono text-foreground break-all">{approval.id}</dd>
                    </div>
                    {meta.invocationId && (
                      <div>
                        <dt className="text-muted-foreground">Invocation ID</dt>
                        <dd className="font-mono text-foreground break-all">{meta.invocationId}</dd>
                      </div>
                    )}
                    {meta.argumentsHash && (
                      <div>
                        <dt className="text-muted-foreground">Arguments hash</dt>
                        <dd className="font-mono text-foreground break-all">{meta.argumentsHash}</dd>
                      </div>
                    )}
                  </dl>
                  <pre
                    className={cn(
                      "max-h-72 overflow-auto rounded-lg border border-border/60 bg-background p-3 font-mono text-(length:--text-micro) text-muted-foreground",
                      ANALYTICS_MASK_CLASS,
                    )}
                  >
                    {JSON.stringify(approval.payload, null, 2)}
                  </pre>
                </div>
              )}
            </div>
          </div>
        </div>
      </Card>
    );
  }

  // Direction A — Compact Scannable Card (default)
  const hasFooter =
    showResolutionButtons ||
    Boolean(onRequestRevision && approval.status === "pending") ||
    Boolean(onResubmit && approval.status === "revision_requested") ||
    Boolean(detailLink || onOpen) ||
    Boolean(linkedIssues?.length || meta.issueIdentifier || meta.issueId);

  return (
    <Card
      data-layout="tool-action-compact"
      className={cn(
        "block space-y-3.5 p-5",
        uiStyle("border-border/70", "border-border"),
      )}
    >
      {provenanceHeader}
      {heroTargetBlock}
      {rationaleBlock}
      {impactCallout}

      {/* Exact Details — Visible by default */}
      <div className="rounded-lg border border-border/60 bg-muted/30 p-3.5 space-y-3">
        {meta.diffFields.length > 0 ? (
          <DiffFieldsTable meta={meta} />
        ) : meta.contentPreview ? (
          <div className="space-y-2.5">
            <div className="space-y-1">
              <p className="text-(length:--text-micro) font-medium uppercase tracking-(--tracking-label) text-muted-foreground">
                {meta.contentPreview.label}
              </p>
              <MarkdownBody className={cn("text-sm leading-6 text-foreground", ANALYTICS_MASK_CLASS)}>
                {meta.contentPreview.value}
              </MarkdownBody>
            </div>
            {meta.parameters.filter((p) => !p.isContentBlock && p.value !== meta.contentPreview?.value).length > 0 && (
              <div className="border-t border-border/50 pt-2.5">
                <StructuredParametersTable
                  meta={{
                    ...meta,
                    parameters: meta.parameters.filter(
                      (p) => !p.isContentBlock && p.value !== meta.contentPreview?.value,
                    ),
                  }}
                />
              </div>
            )}
          </div>
        ) : meta.parameters.length > 0 ? (
          <StructuredParametersTable meta={meta} />
        ) : meta.previewMarkdown ? (
          <MarkdownBody className={cn("text-xs leading-5 text-foreground/90", ANALYTICS_MASK_CLASS)}>
            {meta.previewMarkdown}
          </MarkdownBody>
        ) : (
          <p className="text-xs text-muted-foreground">{meta.impactSummary}</p>
        )}
      </div>

      <TechnicalDisclosure approval={approval} meta={meta} />

      {approval.decisionNote && (
        <div
          className={cn(
            "rounded-lg border border-border/60 px-3.5 py-2.5 text-xs leading-5 text-muted-foreground",
            uiStyle("bg-muted/30", "bg-muted"),
          )}
        >
          <span className="font-medium text-foreground">Decision note:</span>{" "}
          {approval.decisionNote}
        </div>
      )}

      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}

      {hasFooter && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/60 pt-3.5">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <LinkedTasksStrip linkedIssues={linkedIssues} meta={meta} />
            {detailLink ? (
              <Link
                to={detailLink}
                className={cn(
                  buttonVariants({ variant: "ghost", size: "sm" }),
                  "h-auto px-2 py-1 text-xs text-muted-foreground",
                )}
              >
                View details
              </Link>
            ) : onOpen ? (
              <Button
                variant="ghost"
                size="sm"
                className="h-auto px-2 py-1 text-xs text-muted-foreground"
                onClick={onOpen}
              >
                View details
              </Button>
            ) : null}
          </div>
          {actionBar}
        </div>
      )}
    </Card>
  );
}
