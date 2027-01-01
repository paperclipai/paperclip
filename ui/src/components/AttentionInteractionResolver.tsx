import { useEffect, useMemo, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAccountBoundMutation } from "../hooks/useAccountBoundMutation";
import { Loader2 } from "lucide-react";
import type { Agent } from "@paperclipai/shared";
import type { CompanyUserProfile } from "@/lib/company-members";
import { issuesApi } from "../api/issues";
import { queryKeys } from "../lib/queryKeys";
import { invalidateInteractionRecordViews } from "../lib/attention-record-views";
import {
  interactionReadinessRefetchInterval,
  isInteractionPreparingApproval,
  isIssueThreadInteraction,
  type AskUserQuestionsAnswer,
  type AskUserQuestionsInteraction,
  type IssueThreadInteraction,
  type RequestCheckboxConfirmationInteraction,
  type RequestConfirmationInteraction,
  type RequestDecisionViewInteraction,
  type RequestItemVerdictsInteraction,
  type RequestItemVerdictValue,
  type SuggestTasksInteraction,
} from "../lib/issue-thread-interactions";
import { useAttentionActionConfirmation } from "./AttentionCloseMenu";
import { DecisionCardFooter } from "./DecisionCardFooter";
import { IssueThreadInteractionCard } from "./IssueThreadInteractionCard";

interface AttentionInteractionResolverProps {
  companyId: string;
  issueId: string;
  interactionId: string;
  agentMap?: Map<string, Agent>;
  currentUserId?: string | null;
  userLabelMap?: ReadonlyMap<string, string> | null;
  userProfileMap?: ReadonlyMap<string, CompanyUserProfile> | null;
  footerSlot?: ReactNode;
  /** A ready-made panel row for the decision's artifact, first in the compact
   * card's context panel (PAP-775). */
  artifactRow?: ReactNode;
  /** The same decision is shown in another view (card + Review side panel):
   * share one Revise… draft between them (PAP-773). */
  shareReviseDraft?: boolean;
  presentation?: "default" | "coordinator-decision" | "task-question";
  /** The card's audience line already names who may answer (PAP-767). */
  audienceStated?: boolean;
  /** Called synchronously when a terminal resolution mutation starts, for optimistic UI. */
  onResolving?: (optimistic?: { label?: string; outcome?: string }) => void;
  /** Called if an optimistic resolution mutation fails so the card can roll back. */
  onResolveFailed?: (error?: unknown) => void;
  /** Successful updates include partial item reviews; inspect status before settling the whole card. */
  onResolved?: (interaction?: IssueThreadInteraction) => void;
  /** Optional hydrated interaction already loaded by a batched endpoint (e.g. pending-questions). */
  initialInteraction?: IssueThreadInteraction | null;
}

function interactionTimestampMs(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const parsed = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Pick the fresher projection of an interaction between the shared per-issue
 * React Query cache and a batched hydrated feed record.
 *
 * Workspace finalization readiness (`acceptanceBlocker: "workspace_sync_pending"` -> ready)
 * is a read-time projection that clears without bumping `updated_at`, so a ready
 * record supersedes an older preparing record of the same version.
 */
export function pickFreshestInteraction(
  cached: IssueThreadInteraction | null | undefined,
  hydrated: IssueThreadInteraction | null | undefined,
  options?: {
    cachedUpdatedAt?: number;
    hydratedReceivedAt?: number;
  },
): IssueThreadInteraction | null {
  const validCached = cached && isIssueThreadInteraction(cached) ? cached : null;
  const validHydrated = hydrated && isIssueThreadInteraction(hydrated) ? hydrated : null;
  if (!validCached) return validHydrated;
  if (!validHydrated) return validCached;

  const cachedSettled = validCached.status !== "pending";
  const hydratedSettled = validHydrated.status !== "pending";
  if (cachedSettled !== hydratedSettled) {
    return cachedSettled ? validCached : validHydrated;
  }

  const cachedUpdatedMs = interactionTimestampMs(validCached.updatedAt);
  const hydratedUpdatedMs = interactionTimestampMs(validHydrated.updatedAt);
  if (cachedUpdatedMs !== null && hydratedUpdatedMs !== null && cachedUpdatedMs !== hydratedUpdatedMs) {
    return cachedUpdatedMs > hydratedUpdatedMs ? validCached : validHydrated;
  }

  const cachedDismissedMs = interactionTimestampMs(validCached.dismissedAt);
  const hydratedDismissedMs = interactionTimestampMs(validHydrated.dismissedAt);
  if (cachedDismissedMs !== hydratedDismissedMs) {
    if (cachedDismissedMs === null) return validHydrated;
    if (hydratedDismissedMs === null) return validCached;
    return cachedDismissedMs > hydratedDismissedMs ? validCached : validHydrated;
  }

  const cachedPreparing = isInteractionPreparingApproval(validCached);
  const hydratedPreparing = isInteractionPreparingApproval(validHydrated);
  if (cachedPreparing !== hydratedPreparing) {
    return cachedPreparing ? validHydrated : validCached;
  }

  if (
    typeof options?.cachedUpdatedAt === "number"
    && options.cachedUpdatedAt > 0
    && typeof options?.hydratedReceivedAt === "number"
    && options.hydratedReceivedAt > 0
    && options.cachedUpdatedAt !== options.hydratedReceivedAt
  ) {
    return options.cachedUpdatedAt >= options.hydratedReceivedAt ? validCached : validHydrated;
  }

  return validCached;
}

export function replaceResolvedInteraction(
  current: IssueThreadInteraction[] | undefined,
  resolvedInteraction: IssueThreadInteraction,
): IssueThreadInteraction[] {
  const existing = current ?? [];
  const index = existing.findIndex((entry) => entry.id === resolvedInteraction.id);
  if (index < 0) return [...existing, resolvedInteraction];
  return existing.map((entry, entryIndex) =>
    entryIndex === index ? resolvedInteraction : entry,
  );
}

/**
 * Lazily fetches the full issue-thread interaction referenced by an attention
 * row and renders the existing {@link IssueThreadInteractionCard} inline, so
 * confirmations and questions are answerable in-row without leaving the queue
 * (converged PAP-12628). Reviews never reach here — they deep-link.
 *
 * There is no Cancel here: closing a request is the card's Close… menu
 * ("Withdraw request"), which works for every interaction kind (PAP-749 plan
 * §2, Rule 6). The task page keeps its own controls.
 */
export function AttentionInteractionResolver({
  companyId,
  issueId,
  interactionId,
  agentMap,
  currentUserId,
  userLabelMap,
  userProfileMap,
  presentation,
  audienceStated,
  footerSlot,
  artifactRow,
  shareReviseDraft,
  onResolving,
  onResolveFailed,
  onResolved,
  initialInteraction,
}: AttentionInteractionResolverProps) {
  const queryClient = useQueryClient();
  const confirmAction = useAttentionActionConfirmation();

  const hydratedInitialInteraction = useMemo<IssueThreadInteraction | null>(() => {
    return initialInteraction && initialInteraction.id === interactionId && isIssueThreadInteraction(initialInteraction)
      ? initialInteraction
      : null;
  }, [initialInteraction, interactionId]);
  const hydratedReceivedAt = useMemo(
    () => (hydratedInitialInteraction ? Date.now() : 0),
    [hydratedInitialInteraction],
  );

  const shouldFetchInteractions = Boolean(issueId) && (
    !hydratedInitialInteraction
    || isInteractionPreparingApproval(hydratedInitialInteraction)
  );
  const { data: interactions, dataUpdatedAt, isLoading } = useQuery({
    queryKey: queryKeys.issues.interactions(issueId),
    queryFn: () => issuesApi.listInteractions(issueId),
    enabled: shouldFetchInteractions,
    refetchInterval: (query) =>
      interactionReadinessRefetchInterval(
        query.state.data ?? (hydratedInitialInteraction ? [hydratedInitialInteraction] : undefined),
      ),
  });

  const cachedMatch = useMemo(
    () => (interactions ?? []).find((entry) => entry.id === interactionId) ?? null,
    [interactions, interactionId],
  );

  const interaction = useMemo<IssueThreadInteraction | null>(
    () =>
      pickFreshestInteraction(cachedMatch, hydratedInitialInteraction, {
        cachedUpdatedAt: dataUpdatedAt,
        hydratedReceivedAt,
      }),
    [cachedMatch, dataUpdatedAt, hydratedInitialInteraction, hydratedReceivedAt],
  );

  useEffect(() => {
    if (!issueId || !cachedMatch || !hydratedInitialInteraction) return;
    if (interaction === hydratedInitialInteraction && interaction !== cachedMatch) {
      queryClient.setQueryData<IssueThreadInteraction[] | undefined>(
        queryKeys.issues.interactions(issueId),
        (current) => (current ? replaceResolvedInteraction(current, hydratedInitialInteraction) : current),
      );
    }
  }, [cachedMatch, hydratedInitialInteraction, interaction, issueId, queryClient]);

  const invalidate = (resolvedInteraction?: IssueThreadInteraction) => {
    // Cancel old reads before publishing the write's canonical response.
    invalidateInteractionRecordViews(queryClient, companyId, resolvedInteraction);
    // The accept route returns the fully stitched interaction (including
    // secretProposal.executed/failed). Put that receipt in the cache before
    // invalidating so the attention surface never flashes a generic Accepted
    // state while the refetch catches up.
    if (resolvedInteraction) {
      queryClient.setQueryData<IssueThreadInteraction[] | undefined>(
        queryKeys.issues.interactions(issueId),
        (current) => replaceResolvedInteraction(current, resolvedInteraction),
      );
    }
    onResolved?.(resolvedInteraction);
  };

  const acceptMutation = useAccountBoundMutation({
    meta: { replay: "idempotent" },
    mutationFn: (input: {
      interaction: SuggestTasksInteraction | RequestConfirmationInteraction | RequestCheckboxConfirmationInteraction;
      selectedClientKeys?: string[];
      selectedOptionIds?: string[];
      rememberAction?: boolean;
    }) =>
      issuesApi.acceptInteraction(issueId, input.interaction.id, {
        selectedClientKeys: input.selectedClientKeys,
        selectedOptionIds: input.selectedOptionIds,
        rememberAction: input.rememberAction,
      }),
    onMutate: () => onResolving?.({ label: "Approved", outcome: "accepted" }),
    onError: (err) => onResolveFailed?.(err),
    onSuccess: invalidate,
  });

  const rejectMutation = useAccountBoundMutation({
    meta: { replay: "idempotent" },
    mutationFn: (input: { interactionId: string; reason?: string }) =>
      issuesApi.rejectInteraction(issueId, input.interactionId, input.reason),
    onMutate: () => onResolving?.({ label: "Rejected", outcome: "rejected" }),
    onError: (err) => onResolveFailed?.(err),
    onSuccess: invalidate,
  });

  const respondMutation = useAccountBoundMutation({
    meta: { replay: "idempotent" },
    mutationFn: (input: { interactionId: string; answers: AskUserQuestionsAnswer[] }) =>
      issuesApi.respondToInteraction(issueId, input.interactionId, { answers: input.answers }),
    onMutate: () => onResolving?.({ label: "Answered", outcome: "answered" }),
    onError: (err) => onResolveFailed?.(err),
    onSuccess: invalidate,
  });

  const verdictsMutation = useAccountBoundMutation({
    meta: { replay: "idempotent" },
    mutationFn: (input: {
      interactionId: string;
      verdicts: { id: string; verdict: RequestItemVerdictValue; reason?: string }[];
    }) => issuesApi.submitInteractionVerdicts(issueId, input.interactionId, input.verdicts),
    onSuccess: invalidate,
  });

  const decisionMutation = useMutation({
    mutationFn: (input: {
      interactionId: string;
      decision: { value: unknown; summary: string };
    }) => issuesApi.submitInteractionDecision(issueId, input.interactionId, input.decision),
    onMutate: () => onResolving?.({ label: "Submitted", outcome: "answered" }),
    onError: (err) => onResolveFailed?.(err),
    onSuccess: invalidate,
  });

  const cancelMutation = useMutation({
    mutationFn: (input: { interactionId: string }) =>
      issuesApi.cancelInteraction(issueId, input.interactionId),
    onMutate: () => onResolving?.({ label: "Cancelled", outcome: "cancelled" }),
    onError: (err) => onResolveFailed?.(err),
    onSuccess: invalidate,
  });

  if (!interaction && isLoading) {
    return (
      <div className="space-y-3 py-3">
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading decision…
        </div>
        <DecisionCardFooter leading={footerSlot} />
      </div>
    );
  }

  if (!interaction) {
    return (
      <div className="space-y-3 py-3">
        <p className="text-xs text-muted-foreground">
          This decision is no longer available — it may have been resolved elsewhere.
        </p>
        <DecisionCardFooter leading={footerSlot} />
      </div>
    );
  }

  return (
    <IssueThreadInteractionCard
      questionView="inbox"
      interaction={interaction}
      presentationVariant={presentation}
      audienceStated={audienceStated}
      footerSlot={footerSlot}
      artifactRow={artifactRow}
      primaryActionOnRight={presentation === "coordinator-decision"}
      shareReviseDraft={shareReviseDraft}
      agentMap={agentMap}
      currentUserId={currentUserId}
      userLabelMap={userLabelMap}
      userProfileMap={userProfileMap}
      onAcceptInteraction={async (target, selectedClientKeys, selectedOptionIds, rememberAction) => {
        await confirmAction();
        await acceptMutation.mutateAsync({ interaction: target, selectedClientKeys, selectedOptionIds, rememberAction });
      }}
      onRejectInteraction={async (target, reason) => {
        await confirmAction();
        await rejectMutation.mutateAsync({ interactionId: target.id, reason });
      }}
      onSubmitInteractionAnswers={async (target: AskUserQuestionsInteraction, answers) => {
        await confirmAction();
        await respondMutation.mutateAsync({ interactionId: target.id, answers });
      }}
      onSubmitInteractionVerdicts={async (target: RequestItemVerdictsInteraction, verdicts) => {
        await confirmAction();
        await verdictsMutation.mutateAsync({ interactionId: target.id, verdicts });
      }}
      onSubmitInteractionDecision={async (target: RequestDecisionViewInteraction, decision) => {
        await confirmAction();
        await decisionMutation.mutateAsync({ interactionId: target.id, decision });
      }}
      onCancelInteraction={async (target) => {
        await confirmAction();
        await cancelMutation.mutateAsync({ interactionId: target.id });
      }}
    />
  );
}
