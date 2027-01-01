import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  Clock,
  EyeOff,
  KeyRound,
  Link2,
  Loader2,
  ShieldAlert,
  X,
  XCircle,
} from "lucide-react";
import type {
  ApproveSecretProposalInput,
  SecretProposalStatus,
  SecretProposalView,
} from "@paperclipai/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Link } from "react-router-dom";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { secretsApi } from "@/api/secrets";
import { describeError } from "@/api/errors";
import { queryKeys } from "@/lib/queryKeys";
import { brandChipBadge } from "@/lib/status-colors";
import { cn, formatDateTime } from "@/lib/utils";
import { useOptionalToastActions } from "@/context/ToastContext";
import {
  AgentRefChip,
  DeliveryBadge,
  FingerprintChip,
  ProposalJustification,
  UserRefChip,
  bindingEnvKey,
  bindingSecretLabel,
} from "@/pages/secrets/proposal-review";
import { AgentAvatar } from "@/components/AgentAvatar";
import { SecretPathName } from "@/pages/secrets/SecretPathName";

export interface SuggestedSecretsApprovalCardProps {
  proposals: SecretProposalView[];
  companyPrefix?: string | null;
  approvingIds?: ReadonlySet<string> | readonly string[];
  rejectingIds?: ReadonlySet<string> | readonly string[];
  errorsById?: Readonly<Record<string, string | null | undefined>>;
  globalError?: string | null;
  onApprove?: (
    proposal: SecretProposalView,
    input?: ApproveSecretProposalInput,
  ) => Promise<void> | void;
  onReject?: (
    proposal: SecretProposalView,
    reason: string,
  ) => Promise<void> | void;
  onApproveAll?: (proposals: SecretProposalView[]) => Promise<void> | void;
  approvingAll?: boolean;
  /** Show quiet secondary link to Company Secrets (true inline in task/chat, false on the Secrets page itself). */
  showCompanySecretsLink?: boolean;
  className?: string;
}

function issueHrefForProposal(
  issue: NonNullable<SecretProposalView["originIssue"]>,
  companyPrefix?: string | null,
): string {
  return companyPrefix
    ? `/${companyPrefix}/issues/${issue.key}`
    : `/issues/${issue.key}`;
}

function ProposalProvenanceBar({
  proposal,
  companyPrefix,
  compact = false,
}: {
  proposal: SecretProposalView;
  companyPrefix?: string | null;
  compact?: boolean;
}) {
  return (
    <div
      data-testid={compact ? `suggested-secret-origin-${proposal.id}` : "suggested-secret-header-provenance"}
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground",
        compact ? "mb-2.5 border-b border-border/60 pb-2" : "mt-2",
      )}
    >
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <span className="text-muted-foreground">Recommended by</span>
        <AgentRefChip
          agent={proposal.proposedBy}
          className="font-medium text-foreground"
        />
      </span>

      {proposal.responsibleUser ? (
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <span className="text-muted-foreground">Responsible</span>
          <UserRefChip
            user={proposal.responsibleUser}
            className="font-medium text-foreground"
          />
        </span>
      ) : null}

      {proposal.originIssue ? (
        <span className="inline-flex min-w-0 items-center gap-1">
          <span className="text-muted-foreground">Task</span>
          <Link
            to={issueHrefForProposal(proposal.originIssue, companyPrefix)}
            className="inline-flex min-w-0 items-center gap-1 font-medium text-foreground transition-colors hover:underline"
          >
            <span className="shrink-0 font-mono text-(length:--text-micro)">
              {proposal.originIssue.key}
            </span>
            <span className="truncate">{proposal.originIssue.title}</span>
          </Link>
        </span>
      ) : null}
    </div>
  );
}

function hasId(
  collection: ReadonlySet<string> | readonly string[] | undefined,
  id: string,
): boolean {
  if (!collection) return false;
  return "has" in collection ? collection.has(id) : collection.includes(id);
}

function expirySummary(expiresAt: string): { label: string; urgent: boolean } | null {
  const ms = new Date(expiresAt).getTime() - Date.now();
  if (Number.isNaN(ms)) return null;
  if (ms <= 0) return { label: "Expired", urgent: true };
  const hours = Math.floor(ms / 3_600_000);
  if (hours < 24) {
    return { label: hours <= 1 ? "Expires in <1h" : `Expires in ${hours}h`, urgent: true };
  }
  const days = Math.floor(hours / 24);
  return { label: `Expires in ${days}d`, urgent: days <= 2 };
}

function ProposalStatusBadge({ status }: { status: SecretProposalStatus }) {
  if (status === "pending") {
    return (
      <Badge variant="outline" className={cn("h-5 gap-1 px-1.5 text-(length:--text-nano) font-medium", brandChipBadge.amber)}>
        <Clock className="size-3" />
        Pending approval
      </Badge>
    );
  }
  if (status === "approved") {
    return (
      <Badge variant="outline" className={cn("h-5 gap-1 px-1.5 text-(length:--text-nano) font-medium", brandChipBadge.green)}>
        <CheckCircle2 className="size-3" />
        Approved
      </Badge>
    );
  }
  if (status === "rejected") {
    return (
      <Badge variant="outline" className={cn("h-5 gap-1 px-1.5 text-(length:--text-nano) font-medium", brandChipBadge.red)}>
        <XCircle className="size-3" />
        Rejected
      </Badge>
    );
  }
  return (
    <Badge variant="outline" className={cn("h-5 gap-1 px-1.5 text-(length:--text-nano) font-medium", brandChipBadge.gray)}>
      <Clock className="size-3" />
      {status === "expired" ? "Expired" : "Withdrawn"}
    </Badge>
  );
}

function SuggestedSecretItem({
  proposal,
  companyPrefix,
  showItemProvenance,
  isApproving,
  isRejecting,
  error,
  onApprove,
  onReject,
}: {
  proposal: SecretProposalView;
  companyPrefix?: string | null;
  showItemProvenance: boolean;
  isApproving: boolean;
  isRejecting: boolean;
  error: string | null;
  onApprove?: (
    proposal: SecretProposalView,
    input?: ApproveSecretProposalInput,
  ) => Promise<void> | void;
  onReject?: (
    proposal: SecretProposalView,
    reason: string,
  ) => Promise<void> | void;
}) {
  const rejectReasonId = useId();
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);

  const isPending = proposal.status === "pending";
  const isBusy = isApproving || isRejecting;
  const isSecret = proposal.kind === "secret";
  const needsCascade = !isSecret && Boolean(proposal.secretProposalId);
  const expiry = isPending ? expirySummary(proposal.expiresAt) : null;
  const envAlias = !isSecret ? bindingEnvKey(proposal) : null;
  const bindingTargetSecret = !isSecret ? bindingSecretLabel(proposal) : null;

  useEffect(() => {
    if (!isPending) {
      setRejectOpen(false);
      setRejectReason("");
      setValidationError(null);
    }
  }, [isPending]);

  const handleApprove = () => {
    if (!onApprove || isBusy || !proposal.viewerCanApprove) return;
    setValidationError(null);
    void onApprove(proposal, needsCascade ? { cascade: true } : {});
  };

  const handleConfirmReject = () => {
    if (!onReject || isBusy || !proposal.viewerCanApprove) return;
    const trimmed = rejectReason.trim();
    if (!trimmed) {
      setValidationError("Add a short reason before rejecting.");
      return;
    }
    setValidationError(null);
    void onReject(proposal, trimmed);
  };

  return (
    <div
      data-testid={`suggested-secret-item-${proposal.id}`}
      className={cn(
        "rounded-md border border-border/80 bg-muted/30 p-3.5 transition-colors",
        !isPending && "bg-muted/15",
      )}
    >
      {showItemProvenance ? (
        <ProposalProvenanceBar
          proposal={proposal}
          companyPrefix={companyPrefix}
          compact
        />
      ) : null}

      {/* Top row: key/name + status */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 font-mono text-sm font-semibold text-foreground">
              {isSecret ? (
                <KeyRound className="size-3.5 shrink-0 text-muted-foreground" />
              ) : (
                <Link2 className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              {isSecret ? (
                <SecretPathName
                  name={proposal.proposedName ?? proposal.proposedKey ?? "unnamed"}
                />
              ) : (
                <span className="break-all">
                  {bindingTargetSecret?.name ?? "secret"}
                </span>
              )}
            </span>

            {isSecret &&
            proposal.proposedKey &&
            proposal.proposedKey !== proposal.proposedName ? (
              <Badge
                variant="outline"
                className="h-5 px-1.5 font-mono text-(length:--text-nano) font-normal text-muted-foreground"
              >
                {proposal.proposedKey}
              </Badge>
            ) : null}

            {!isSecret && proposal.configPath ? (
              <DeliveryBadge configPath={proposal.configPath} />
            ) : (
              <Badge
                variant="outline"
                className="h-5 px-1.5 text-(length:--text-nano) font-normal text-muted-foreground"
              >
                Company secret
              </Badge>
            )}
          </div>

          {proposal.proposedDescription ? (
            <p className="text-xs leading-relaxed text-foreground/85">
              {proposal.proposedDescription}
            </p>
          ) : null}
        </div>

        <ProposalStatusBadge status={proposal.status} />
      </div>

      {/* Metadata strip: proposing agent, scope/binding target, hidden value + fingerprint, expiry */}
      <dl className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
        <div className="inline-flex items-center gap-1.5">
          <dt className="sr-only">Proposed by</dt>
          <dd className="inline-flex items-center gap-1">
            <span>Suggested by</span>
            <AgentRefChip
              agent={proposal.proposedBy}
              className="font-medium text-foreground"
            />
          </dd>
        </div>

        {!isSecret && proposal.target ? (
          <div className="inline-flex items-center gap-1">
            <dt className="sr-only">Target binding</dt>
            <dd className="inline-flex items-center gap-1">
              <span>Target</span>
              <AgentRefChip
                agent={proposal.target}
                className="font-medium text-foreground"
              />
              {envAlias ? (
                <code className="rounded bg-muted px-1 py-0.5 font-mono text-(length:--text-micro) text-foreground">
                  {proposal.configPath ?? envAlias}
                </code>
              ) : null}
            </dd>
          </div>
        ) : (
          <div className="inline-flex items-center gap-1">
            <dt className="sr-only">Scope</dt>
            <dd>Scope: Company-wide</dd>
          </div>
        )}

        {isSecret ? (
          <div className="inline-flex items-center gap-1.5">
            <dt className="sr-only">Secret value status</dt>
            <dd className="inline-flex items-center gap-1.5">
              <span className="inline-flex items-center gap-1">
                <EyeOff className="size-3 shrink-0" />
                Value hidden
              </span>
              {proposal.valueFingerprintSha256 || proposal.valueLength != null ? (
                <FingerprintChip
                  fingerprint={proposal.valueFingerprintSha256}
                  length={proposal.valueLength}
                  className="text-(length:--text-micro)"
                />
              ) : null}
            </dd>
          </div>
        ) : null}

        {expiry ? (
          <div className="inline-flex items-center gap-1">
            <dt className="sr-only">Expiry</dt>
            <dd
              className={cn(
                "inline-flex items-center gap-1",
                expiry.urgent && "text-warning",
              )}
            >
              <Clock className="size-3 shrink-0" />
              {expiry.label}
            </dd>
          </div>
        ) : null}
      </dl>

      {/* Agent-authored justification (framed as untrusted claim) */}
      <ProposalJustification
        justification={proposal.justification}
        className="mt-2.5"
      />

      {/* Inline error banner */}
      {error ? (
        <div
          role="alert"
          className="mt-3 flex items-start gap-2 rounded-md border border-destructive/40 bg-danger-surface px-3 py-2 text-xs text-destructive"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 flex-1">{error}</span>
        </div>
      ) : null}

      {/* Pending controls OR permission notice OR terminal resolution receipt */}
      {isPending ? (
        !proposal.viewerCanApprove ? (
          <div
            data-testid={`suggested-secret-permission-denied-${proposal.id}`}
            className="mt-3 flex items-start gap-2 rounded-md border border-warning/30 bg-warning-surface px-3 py-2 text-xs text-warning"
          >
            <ShieldAlert className="mt-0.5 size-3.5 shrink-0" />
            <span>
              {proposal.approveBlockReason ??
                "Company admin access is required to approve or reject this secret."}
            </span>
          </div>
        ) : rejectOpen ? (
          <div className="mt-3 space-y-2 rounded-md border border-border bg-background/70 p-2.5">
            <label
              htmlFor={rejectReasonId}
              className="block text-xs font-medium text-foreground"
            >
              Why should this {isSecret ? "secret not be saved" : "access not be granted"}?
            </label>
            <Textarea
              id={rejectReasonId}
              value={rejectReason}
              onChange={(event) => {
                setRejectReason(event.target.value);
                if (validationError) setValidationError(null);
              }}
              placeholder="Add a brief reason for the agent..."
              rows={2}
              disabled={isBusy}
              className="min-h-14 text-xs"
            />
            {validationError ? (
              <p role="alert" className="text-xs text-destructive">
                {validationError}
              </p>
            ) : null}
            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={isBusy}
                onClick={() => {
                  setRejectOpen(false);
                  setValidationError(null);
                }}
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                disabled={isBusy || !onReject}
                onClick={handleConfirmReject}
              >
                {isRejecting ? (
                  <>
                    <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                    Rejecting…
                  </>
                ) : (
                  "Confirm reject"
                )}
              </Button>
            </div>
          </div>
        ) : (
          <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={isBusy || !onReject}
              onClick={() => {
                setRejectOpen(true);
                setValidationError(null);
              }}
            >
              <X className="mr-1 size-3.5" />
              Reject
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={isBusy || !onApprove}
              onClick={handleApprove}
            >
              {isApproving ? (
                <>
                  <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                  Approving…
                </>
              ) : (
                <>
                  <Check className="mr-1 size-3.5" />
                  {needsCascade
                    ? "Approve secret & access"
                    : isSecret
                      ? "Approve secret"
                      : "Approve access"}
                </>
              )}
            </Button>
          </div>
        )
      ) : (
        <div
          data-testid={`suggested-secret-resolution-${proposal.id}`}
          className={cn(
            "mt-3 flex items-start gap-2 rounded-md border px-3 py-2 text-xs",
            proposal.status === "approved" &&
              "border-success/35 bg-success-surface text-success",
            proposal.status === "rejected" &&
              "border-destructive/35 bg-danger-surface text-destructive",
            (proposal.status === "expired" || proposal.status === "withdrawn") &&
              "border-border bg-muted/40 text-muted-foreground",
          )}
        >
          {proposal.status === "approved" ? (
            <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" />
          ) : proposal.status === "rejected" ? (
            <XCircle className="mt-0.5 size-3.5 shrink-0" />
          ) : (
            <Clock className="mt-0.5 size-3.5 shrink-0" />
          )}
          <div className="min-w-0 flex-1 space-y-0.5">
            <p className="font-medium">
              {proposal.status === "approved"
                ? isSecret
                  ? "Saved to Company Secrets"
                  : `Binding applied${proposal.appliedBindingConfigPath ? ` (${proposal.appliedBindingConfigPath})` : ""}`
                : proposal.status === "rejected"
                  ? isSecret
                    ? "Rejected — secret was not saved"
                    : "Rejected — access was not granted"
                  : proposal.status === "expired"
                    ? "Expired before decision"
                    : "Withdrawn by proposing agent"}
              {proposal.resolvedAt ? ` · ${formatDateTime(proposal.resolvedAt)}` : ""}
            </p>
            {proposal.resolutionReason ? (
              <p className="opacity-90">Reason: {proposal.resolutionReason}</p>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}

export function SuggestedSecretsApprovalCard({
  proposals,
  companyPrefix,
  approvingIds,
  rejectingIds,
  errorsById,
  globalError,
  onApprove,
  onReject,
  onApproveAll,
  approvingAll = false,
  showCompanySecretsLink = true,
  className,
}: SuggestedSecretsApprovalCardProps) {
  const pendingProposals = useMemo(
    () => proposals.filter((proposal) => proposal.status === "pending"),
    [proposals],
  );
  const approvablePending = useMemo(
    () => pendingProposals.filter((proposal) => proposal.viewerCanApprove),
    [pendingProposals],
  );

  if (proposals.length === 0) return null;

  const isMultiple = proposals.length > 1;
  const firstProposal = proposals[0]!;
  const hasSharedProvenance = proposals.every(
    (item) =>
      item.proposedBy.id === firstProposal.proposedBy.id &&
      (item.responsibleUser?.id ?? null) === (firstProposal.responsibleUser?.id ?? null) &&
      (item.originIssue?.id ?? null) === (firstProposal.originIssue?.id ?? null),
  );
  const secretsHref = companyPrefix
    ? `/${companyPrefix}/company/settings/secrets?tab=proposals`
    : "/company/settings/secrets?tab=proposals";

  const heading =
    pendingProposals.length > 1
      ? `${pendingProposals.length} suggested secrets awaiting approval`
      : pendingProposals.length === 1
        ? pendingProposals[0]!.kind === "secret"
          ? "Suggested company secret"
          : "Suggested secret access"
        : isMultiple
          ? `${proposals.length} suggested secrets`
          : firstProposal.kind === "secret"
            ? "Suggested company secret"
            : "Suggested secret access";

  return (
    <section
      aria-label="Suggested secrets approval"
      data-testid="suggested-secrets-approval-card"
      className={cn(
        "w-full rounded-lg border border-border bg-card shadow-(--shadow-decision)",
        ANALYTICS_MASK_CLASS,
        className,
      )}
    >
      {/* Card Header */}
      <header className="border-b border-border/70 px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2.5">
            {hasSharedProvenance ? (
              <AgentAvatar
                agent={firstProposal.proposedBy}
                size={32}
                className="shrink-0"
              />
            ) : (
              <div
                aria-hidden
                className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border/70 bg-muted/60 text-foreground"
              >
                <KeyRound className="size-4" />
              </div>
            )}
            <div className="min-w-0">
              <h3 className="text-sm font-semibold leading-tight text-foreground">
                {heading}
              </h3>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {pendingProposals.length > 0
                  ? "Review and approve directly here — raw secret values are never exposed."
                  : "All suggested secrets have been decided."}
              </p>
            </div>
          </div>

          {approvablePending.length > 1 && onApproveAll ? (
            <Button
              type="button"
              size="sm"
              disabled={approvingAll}
              onClick={() => void onApproveAll(approvablePending)}
            >
              {approvingAll ? (
                <>
                  <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                  Approving all…
                </>
              ) : (
                <>
                  <Check className="mr-1 size-3.5" />
                  Approve all ({approvablePending.length})
                </>
              )}
            </Button>
          ) : null}
        </div>

        {hasSharedProvenance ? (
          <ProposalProvenanceBar
            proposal={firstProposal}
            companyPrefix={companyPrefix}
          />
        ) : null}
      </header>

      {/* Global error banner */}
      {globalError ? (
        <div
          role="alert"
          className="mx-4 mt-3 flex items-start gap-2 rounded-md border border-destructive/40 bg-danger-surface px-3 py-2 text-xs text-destructive"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span>{globalError}</span>
        </div>
      ) : null}

      {/* Proposal items */}
      <div className="space-y-2.5 p-4">
        {proposals.map((proposal) => (
          <SuggestedSecretItem
            key={proposal.id}
            proposal={proposal}
            companyPrefix={companyPrefix}
            showItemProvenance={!hasSharedProvenance}
            isApproving={approvingAll || hasId(approvingIds, proposal.id)}
            isRejecting={hasId(rejectingIds, proposal.id)}
            error={errorsById?.[proposal.id] ?? null}
            onApprove={onApprove}
            onReject={onReject}
          />
        ))}
      </div>

      {/* Quiet secondary fallback link */}
      {showCompanySecretsLink ? (
        <footer className="flex items-center justify-between gap-2 border-t border-border/60 px-4 py-2.5 text-xs text-muted-foreground">
          <span>
            {pendingProposals.length > 0
              ? "Approving saves the secret immediately and resumes the agent."
              : "Manage stored credentials anytime in Company Secrets."}
          </span>
          <Link
            to={secretsHref}
            className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
          >
            Company Secrets
            <ArrowUpRight className="size-3.5" />
          </Link>
        </footer>
      ) : null}
    </section>
  );
}

const EMPTY_PROPOSALS: SecretProposalView[] = [];

/**
 * Connected container for TaskChatThread / IssueDetail AND the Company Secrets page.
 * When `issueId` is provided, queries secret proposals linked to that task/conversation
 * (`originIssueId`). When `issueId` is omitted, queries all pending proposals for the
 * company so the Company Secrets page always surfaces recommended secrets for approval.
 */
export function TaskSuggestedSecretsCard({
  companyId,
  companyPrefix,
  issueId,
  onPendingProposalIdsChange,
  showCompanySecretsLink = true,
  className,
}: {
  companyId: string | null | undefined;
  companyPrefix?: string | null;
  issueId?: string | null;
  onPendingProposalIdsChange?: (ids: string[]) => void;
  showCompanySecretsLink?: boolean;
  className?: string;
}) {
  const queryClient = useQueryClient();
  const toastActions = useOptionalToastActions();
  const [approvingIds, setApprovingIds] = useState<Set<string>>(() => new Set());
  const [rejectingIds, setRejectingIds] = useState<Set<string>>(() => new Set());
  const [approvingAll, setApprovingAll] = useState(false);
  const [errorsById, setErrorsById] = useState<Record<string, string | null>>({});
  // Track proposals resolved during this session so they remain visible as resolved receipts.
  const [sessionResolved, setSessionResolved] = useState<Record<string, SecretProposalView>>({});
  const lastReportedIdsRef = useRef<string>("");

  const isTaskScoped = issueId !== undefined;
  const enabled = isTaskScoped
    ? Boolean(companyId && issueId && !issueId.startsWith("chat:"))
    : Boolean(companyId);

  const {
    data: pendingRows = EMPTY_PROPOSALS,
    isError: isLoadError,
    error: loadError,
    refetch,
  } = useQuery({
    queryKey: enabled
      ? isTaskScoped
        ? queryKeys.secrets.proposalsForIssue(companyId!, issueId!)
        : queryKeys.secrets.proposals(companyId!, "pending")
      : ["secret-proposals", "__disabled__"],
    queryFn: () =>
      isTaskScoped && issueId
        ? secretsApi.listProposals(companyId!, "pending", { originIssueId: issueId, limit: 50 })
        : secretsApi.listProposals(companyId!, "pending"),
    enabled,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  // Reset session-resolved cache when switching tasks or companies.
  useEffect(() => {
    setSessionResolved({});
    setErrorsById({});
  }, [companyId, issueId]);

  const proposals = useMemo(() => {
    const byId = new Map<string, SecretProposalView>();
    for (const row of pendingRows) {
      byId.set(row.id, row);
    }
    for (const [id, resolved] of Object.entries(sessionResolved)) {
      if (!byId.has(id)) {
        byId.set(id, resolved);
      }
    }
    return Array.from(byId.values());
  }, [pendingRows, sessionResolved]);

  useEffect(() => {
    const ids = proposals.map((row) => row.id);
    const key = ids.join("\0");
    if (key === lastReportedIdsRef.current) return;
    lastReportedIdsRef.current = key;
    onPendingProposalIdsChange?.(ids);
  }, [proposals, onPendingProposalIdsChange]);

  const invalidateRelated = useCallback(() => {
    if (!companyId) return;
    queryClient.invalidateQueries({ queryKey: ["secret-proposals", companyId] });
    queryClient.invalidateQueries({ queryKey: queryKeys.secrets.list(companyId) });
    if (issueId) {
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.interactions(issueId) });
    }
  }, [companyId, issueId, queryClient]);

  const approveMutation = useMutation({
    mutationFn: ({
      proposal,
      input,
    }: {
      proposal: SecretProposalView;
      input?: ApproveSecretProposalInput;
    }) => secretsApi.approveProposal(companyId!, proposal.id, input ?? {}),
    onMutate: ({ proposal }) => {
      setApprovingIds((prev) => new Set(prev).add(proposal.id));
      setErrorsById((prev) => ({ ...prev, [proposal.id]: null }));
    },
    onSuccess: (resolved) => {
      setSessionResolved((prev) => ({ ...prev, [resolved.id]: resolved }));
      toastActions?.pushToast({
        title: resolved.kind === "secret" ? "Secret approved" : "Access approved",
        body:
          resolved.kind === "secret"
            ? (resolved.proposedName ?? "Secret saved")
            : `${resolved.target?.name ?? "Agent"} · ${bindingEnvKey(resolved) || "access"}`,
        tone: "success",
      });
      invalidateRelated();
    },
    onError: (err, { proposal }) => {
      setErrorsById((prev) => ({ ...prev, [proposal.id]: describeError(err).body }));
    },
    onSettled: (_data, _err, { proposal }) => {
      setApprovingIds((prev) => {
        const next = new Set(prev);
        next.delete(proposal.id);
        return next;
      });
    },
  });

  const rejectMutation = useMutation({
    mutationFn: ({
      proposal,
      reason,
    }: {
      proposal: SecretProposalView;
      reason: string;
    }) => secretsApi.rejectProposal(companyId!, proposal.id, { reason }),
    onMutate: ({ proposal }) => {
      setRejectingIds((prev) => new Set(prev).add(proposal.id));
      setErrorsById((prev) => ({ ...prev, [proposal.id]: null }));
    },
    onSuccess: (resolved) => {
      setSessionResolved((prev) => ({ ...prev, [resolved.id]: resolved }));
      toastActions?.pushToast({
        title: "Secret proposal rejected",
        body: resolved.kind === "secret" ? (resolved.proposedName ?? undefined) : undefined,
        tone: "info",
      });
      invalidateRelated();
    },
    onError: (err, { proposal }) => {
      setErrorsById((prev) => ({ ...prev, [proposal.id]: describeError(err).body }));
    },
    onSettled: (_data, _err, { proposal }) => {
      setRejectingIds((prev) => {
        const next = new Set(prev);
        next.delete(proposal.id);
        return next;
      });
    },
  });

  const handleApproveAll = useCallback(
    async (items: SecretProposalView[]) => {
      if (!companyId || items.length === 0) return;
      setApprovingAll(true);
      try {
        // Approve secret-kind proposals first so dependent binding proposals succeed cleanly.
        const ordered = [...items].sort((a, b) =>
          a.kind === b.kind ? 0 : a.kind === "secret" ? -1 : 1,
        );
        for (const item of ordered) {
          try {
            await approveMutation.mutateAsync({
              proposal: item,
              input: item.kind === "binding" && item.secretProposalId ? { cascade: true } : {},
            });
          } catch {
            // Individual item error is already captured by approveMutation.onError.
          }
        }
      } finally {
        setApprovingAll(false);
      }
    },
    [companyId, approveMutation],
  );

  if (!enabled) return null;
  if (isLoadError && proposals.length === 0) {
    return (
      <section
        data-testid="suggested-secrets-approval-error"
        className={cn(
          "flex items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-xs text-destructive",
          className,
        )}
      >
        <div className="flex items-center gap-2 min-w-0">
          <AlertTriangle className="size-3.5 shrink-0" />
          <span className="truncate">
            Could not load suggested secrets: {describeError(loadError).body}
          </span>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 shrink-0 px-2.5 text-xs"
          onClick={() => void refetch()}
        >
          Retry
        </Button>
      </section>
    );
  }
  if (proposals.length === 0) return null;

  return (
    <SuggestedSecretsApprovalCard
      proposals={proposals}
      companyPrefix={companyPrefix}
      approvingIds={approvingIds}
      rejectingIds={rejectingIds}
      errorsById={errorsById}
      approvingAll={approvingAll}
      onApprove={(proposal, input) => {
        approveMutation.mutate({ proposal, input });
      }}
      onReject={(proposal, reason) => {
        rejectMutation.mutate({ proposal, reason });
      }}
      onApproveAll={handleApproveAll}
      showCompanySecretsLink={showCompanySecretsLink}
      className={className}
    />
  );
}

/**
 * Company-wide recommended/pending secrets section for the Company Secrets page.
 */
export function CompanySuggestedSecretsCard({
  companyId,
  companyPrefix,
  className,
}: {
  companyId: string | null | undefined;
  companyPrefix?: string | null;
  className?: string;
}) {
  return (
    <TaskSuggestedSecretsCard
      companyId={companyId}
      companyPrefix={companyPrefix}
      showCompanySecretsLink={false}
      className={className}
    />
  );
}
