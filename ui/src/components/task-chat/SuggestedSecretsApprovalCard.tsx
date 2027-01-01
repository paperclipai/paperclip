import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  KeyRound,
  Link2,
  Loader2,
  ShieldAlert,
  XCircle,
} from "lucide-react";
import type {
  ApproveSecretProposalInput,
  SecretProposalView,
} from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Link } from "react-router-dom";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { secretsApi } from "@/api/secrets";
import { describeError } from "@/api/errors";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";
import { useOptionalToastActions } from "@/context/ToastContext";
import {
  AgentRefChip,
  ProposalJustification,
  UserRefChip,
  bindingEnvKey,
  bindingSecretLabel,
} from "@/pages/secrets/proposal-review";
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
  /** Link resolved receipts to Company Secrets (true inline in task/chat, false on the Secrets page). */
  showCompanySecretsLink?: boolean;
  /** Show compact agent/user/task provenance per item (false inline in task/chat, true on the Company Secrets page). */
  showProvenance?: boolean;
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

function savedSecretHref(
  proposal: SecretProposalView,
  companyPrefix?: string | null,
): string {
  const base = companyPrefix
    ? `/${companyPrefix}/company/settings/secrets`
    : "/company/settings/secrets";
  return proposal.createdSecretId
    ? `${base}?secret=${encodeURIComponent(proposal.createdSecretId)}`
    : base;
}

function ProposalProvenanceRow({
  proposal,
  companyPrefix,
}: {
  proposal: SecretProposalView;
  companyPrefix?: string | null;
}) {
  return (
    <div
      data-testid={`suggested-secret-origin-${proposal.id}`}
      className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground"
    >
      <AgentRefChip
        agent={proposal.proposedBy}
        className="font-medium text-foreground/85"
      />
      {proposal.responsibleUser ? (
        <>
          <span aria-hidden className="text-border">·</span>
          <UserRefChip
            user={proposal.responsibleUser}
            className="text-muted-foreground"
          />
        </>
      ) : null}
      {proposal.originIssue ? (
        <>
          <span aria-hidden className="text-border">·</span>
          <Link
            to={issueHrefForProposal(proposal.originIssue, companyPrefix)}
            className="inline-flex min-w-0 items-center gap-1 transition-colors hover:text-foreground hover:underline"
          >
            <span className="shrink-0 font-mono text-(length:--text-micro)">
              {proposal.originIssue.key}
            </span>
            <span className="truncate">{proposal.originIssue.title}</span>
          </Link>
        </>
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

function SuggestedSecretItem({
  proposal,
  companyPrefix,
  showCompanySecretsLink,
  showProvenance,
  isApproving,
  isRejecting,
  error,
  onApprove,
  onReject,
}: {
  proposal: SecretProposalView;
  companyPrefix?: string | null;
  showCompanySecretsLink: boolean;
  showProvenance: boolean;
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
  const selfEnvVarName = isSecret ? (proposal.selfEnvVarName ?? null) : null;
  const grantedSelfEnvVar = isSecret
    ? (selfEnvVarName ??
      (proposal.appliedBindingConfigPath?.startsWith("env.")
        ? proposal.appliedBindingConfigPath.slice(4)
        : null))
    : null;
  const needsCascade = !isSecret && Boolean(proposal.secretProposalId);
  const envAlias = !isSecret ? bindingEnvKey(proposal) : null;
  const bindingTargetSecret = !isSecret ? bindingSecretLabel(proposal) : null;
  const summaryText =
    proposal.proposedDescription?.trim() || proposal.justification?.trim() || null;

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
      className="px-4 py-3.5"
    >
      {showProvenance ? (
        <ProposalProvenanceRow
          proposal={proposal}
          companyPrefix={companyPrefix}
        />
      ) : null}

      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-sm font-semibold text-foreground">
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

          {!isSecret && proposal.target ? (
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <span aria-hidden>→</span>
              <span className="font-medium text-foreground/85">
                {proposal.target.name}
              </span>
              {envAlias ? (
                <code className="font-mono text-(length:--text-micro) text-muted-foreground">
                  {proposal.configPath ?? envAlias}
                </code>
              ) : null}
            </span>
          ) : null}
        </div>

        {!isPending ? (
          <span
            data-testid={`suggested-secret-resolution-${proposal.id}`}
            className={cn(
              "inline-flex shrink-0 items-center gap-1 text-xs font-medium",
              proposal.status === "approved" && "text-success",
              proposal.status === "rejected" && "text-destructive",
              (proposal.status === "expired" || proposal.status === "withdrawn") &&
                "text-muted-foreground",
            )}
          >
            {proposal.status === "approved" ? (
              <>
                <CheckCircle2 className="size-3.5 shrink-0" />
                {isSecret ? (
                  showCompanySecretsLink ? (
                    <span>
                      Saved to{" "}
                      <Link
                        to={savedSecretHref(proposal, companyPrefix)}
                        className="underline-offset-4 hover:underline"
                      >
                        Company Secrets
                      </Link>
                      {grantedSelfEnvVar ? (
                        <>
                          {" · granted as "}
                          <code className="font-mono text-(length:--text-micro)">
                            {grantedSelfEnvVar}
                          </code>
                        </>
                      ) : null}
                    </span>
                  ) : grantedSelfEnvVar ? (
                    <span>
                      Saved · granted as{" "}
                      <code className="font-mono text-(length:--text-micro)">
                        {grantedSelfEnvVar}
                      </code>
                    </span>
                  ) : (
                    "Saved"
                  )
                ) : (
                  `Access granted${proposal.appliedBindingConfigPath ? ` (${proposal.appliedBindingConfigPath})` : ""}`
                )}
              </>
            ) : proposal.status === "rejected" ? (
              <>
                <XCircle className="size-3.5 shrink-0" />
                Rejected
              </>
            ) : (
              <>
                <Clock className="size-3.5 shrink-0" />
                {proposal.status === "expired" ? "Expired" : "Withdrawn"}
              </>
            )}
          </span>
        ) : null}
      </div>

      {!showProvenance ? (
        <div
          data-testid={`suggested-secret-attribution-${proposal.id}`}
          className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground"
        >
          <span>Suggested by</span>
          <AgentRefChip
            agent={proposal.proposedBy}
            className="font-medium text-foreground/80"
          />
        </div>
      ) : null}

      {isPending && selfEnvVarName ? (
        <p
          data-testid={`suggested-secret-self-access-${proposal.id}`}
          className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground"
        >
          <Link2 className="size-3.5 shrink-0 text-muted-foreground" />
          <span>
            Approving will also grant{" "}
            <span className="font-medium text-foreground/90">
              {proposal.proposedBy.name}
            </span>{" "}
            access as environment variable{" "}
            <code className="rounded bg-muted px-1 py-0.5 font-mono text-(length:--text-micro) text-foreground">
              {selfEnvVarName}
            </code>
            .
          </span>
        </p>
      ) : null}

      {summaryText ? (
        <ProposalJustification
          justification={summaryText}
          variant="quote"
          className="mt-1.5"
        />
      ) : null}

      {!isPending && proposal.resolutionReason ? (
        <p className="mt-1.5 text-xs text-muted-foreground">
          {proposal.resolutionReason}
        </p>
      ) : null}

      {error ? (
        <p
          role="alert"
          className="mt-2.5 flex items-start gap-1.5 text-xs text-destructive"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 flex-1">{error}</span>
        </p>
      ) : null}

      {isPending ? (
        !proposal.viewerCanApprove ? (
          <p
            data-testid={`suggested-secret-permission-denied-${proposal.id}`}
            className="mt-2.5 flex items-center gap-1.5 text-xs text-muted-foreground"
          >
            <ShieldAlert className="size-3.5 shrink-0 text-warning" />
            <span>
              {proposal.approveBlockReason ??
                "Company admin access is required to approve this secret."}
            </span>
          </p>
        ) : rejectOpen ? (
          <div className="mt-3 space-y-2">
            <label htmlFor={rejectReasonId} className="sr-only">
              Reason for rejecting
            </label>
            <Textarea
              id={rejectReasonId}
              value={rejectReason}
              onChange={(event) => {
                setRejectReason(event.target.value);
                if (validationError) setValidationError(null);
              }}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                  event.preventDefault();
                  handleConfirmReject();
                }
              }}
              placeholder="Reason for rejecting…"
              rows={2}
              disabled={isBusy}
              className="min-h-14 text-sm"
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
          <div className="mt-3 flex items-center justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={isBusy || !onReject}
              onClick={() => {
                setRejectOpen(true);
                setValidationError(null);
              }}
            >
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
              ) : needsCascade || Boolean(selfEnvVarName) ? (
                "Approve & grant"
              ) : isSecret ? (
                "Approve"
              ) : (
                "Approve access"
              )}
            </Button>
          </div>
        )
      ) : null}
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
  showProvenance = false,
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

  return (
    <section
      aria-label="Suggested secrets approval"
      data-testid="suggested-secrets-approval-card"
      className={cn(
        "w-full overflow-hidden rounded-lg border border-border bg-card shadow-(--shadow-decision)",
        ANALYTICS_MASK_CLASS,
        className,
      )}
    >
      {proposals.length > 1 ? (
        <header className="flex items-center justify-between gap-2 border-b border-border/70 px-4 py-2.5">
          <span className="text-xs font-medium text-muted-foreground">
            {pendingProposals.length > 0
              ? `${pendingProposals.length} suggested secrets`
              : `${proposals.length} suggested secrets`}
          </span>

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
                  Approving…
                </>
              ) : (
                `Approve all (${approvablePending.length})`
              )}
            </Button>
          ) : null}
        </header>
      ) : null}

      {globalError ? (
        <div
          role="alert"
          className="flex items-center gap-2 border-b border-destructive/30 bg-danger-surface px-4 py-2 text-xs text-destructive"
        >
          <AlertTriangle className="size-3.5 shrink-0" />
          <span>{globalError}</span>
        </div>
      ) : null}

      <div className="divide-y divide-border/70">
        {proposals.map((proposal) => (
          <SuggestedSecretItem
            key={proposal.id}
            proposal={proposal}
            companyPrefix={companyPrefix}
            showCompanySecretsLink={showCompanySecretsLink}
            showProvenance={showProvenance}
            isApproving={approvingAll || hasId(approvingIds, proposal.id)}
            isRejecting={hasId(rejectingIds, proposal.id)}
            error={errorsById?.[proposal.id] ?? null}
            onApprove={onApprove}
            onReject={onReject}
          />
        ))}
      </div>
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
  showProvenance = false,
  className,
}: {
  companyId: string | null | undefined;
  companyPrefix?: string | null;
  issueId?: string | null;
  onPendingProposalIdsChange?: (ids: string[]) => void;
  showCompanySecretsLink?: boolean;
  showProvenance?: boolean;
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
        title:
          resolved.kind === "secret"
            ? resolved.selfEnvVarName || resolved.appliedBindingConfigPath
              ? "Secret approved & access granted"
              : "Secret approved"
            : "Access approved",
        body:
          resolved.kind === "secret"
            ? resolved.selfEnvVarName || resolved.appliedBindingConfigPath
              ? `${resolved.proposedName ?? "Secret saved"} · ${resolved.proposedBy.name} (${resolved.selfEnvVarName ?? resolved.appliedBindingConfigPath})`
              : (resolved.proposedName ?? "Secret saved")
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
      showProvenance={showProvenance}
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
      showProvenance
      className={className}
    />
  );
}
