import { brandChipBadge } from "./status-colors";
import { uiStyle } from "./ui-refresh";
import { formatDateTime } from "./utils";

type RetryAwareRun = {
  status: string;
  retryOfRunId?: string | null;
  scheduledRetryAt?: string | Date | null;
  scheduledRetryAttempt?: number | null;
  scheduledRetryReason?: string | null;
  retryExhaustedReason?: string | null;
  contextSnapshot?: Record<string, unknown> | null;
};

export type RunRetryStateSummary = {
  kind: "scheduled" | "exhausted" | "attempted";
  badgeLabel: string;
  tone: string;
  detail: string | null;
  secondary: string | null;
  retryOfRunId: string | null;
};

const RETRY_REASON_LABELS: Record<string, string> = {
  native_provider_overloaded: "Model at capacity",
  ai_connection_pool_wait: "Waiting for pool usage to recover",
  provider_limit_wait: "Waiting for provider usage to reset",
  transient_failure: "Transient failure",
  missing_issue_comment: "Missing task comment",
  process_lost: "Process lost",
  assignment_recovery: "Assignment recovery",
  issue_continuation_needed: "Continuation needed",
  max_turns_continuation: "Max-turn continuation",
  interrupted_preparation: "Interrupted setup",
  server_restart: "Server update",
  storage_unavailable_wait: "Waiting for storage",
  ai_connection_busy: "Waiting for AI connection",
  agent_directory_wait: "Waiting for agent files",
  workspace_busy: "Waiting for workspace",
  runtime_update_wait: "Waiting for computer update",
  runtime_capacity_wait: "Waiting for free capacity",
  runner_revision_wait: "Waiting for Runner update",
  environment_provider_wait: "Waiting for sandbox provider",
  interaction_continuation_infra_retry: "Temporary interruption",
  native_safe_replacement: "Fresh session continuation",
};

function readNonEmptyString(value: unknown) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function joinFragments(parts: Array<string | null>) {
  const filtered = parts.filter((part): part is string => Boolean(part));
  return filtered.length > 0 ? filtered.join(" · ") : null;
}

export function formatRetryReason(reason: string | null | undefined) {
  const normalized = readNonEmptyString(reason);
  if (!normalized) return null;
  return RETRY_REASON_LABELS[normalized] ?? normalized.replace(/_/g, " ");
}

export function describeRunRetryState(run: RetryAwareRun): RunRetryStateSummary | null {
  const attempt =
    typeof run.scheduledRetryAttempt === "number" && Number.isFinite(run.scheduledRetryAttempt) && run.scheduledRetryAttempt > 0
      ? run.scheduledRetryAttempt
      : null;
  const attemptLabel = attempt ? `Attempt ${attempt}` : null;
  const isLegacyProviderLimitWait =
    run.scheduledRetryReason === "ai_connection_pool_wait" &&
    run.contextSnapshot?.wakeReason === "provider_limit_retry";
  const effectiveRetryReason = isLegacyProviderLimitWait
    ? "provider_limit_wait"
    : run.scheduledRetryReason;
  const reasonLabel = formatRetryReason(effectiveRetryReason);
  const retryOfRunId = readNonEmptyString(run.retryOfRunId);
  const exhaustedReason = readNonEmptyString(run.retryExhaustedReason);
  const dueAt = run.scheduledRetryAt ? formatDateTime(run.scheduledRetryAt) : null;
  const isMaxTurnContinuation = effectiveRetryReason === "max_turns_continuation";
  const hasRetryMetadata =
    Boolean(retryOfRunId)
    || Boolean(reasonLabel)
    || Boolean(dueAt)
    || Boolean(attemptLabel)
    || Boolean(exhaustedReason);

  if (!hasRetryMetadata) return null;

  if (run.status === "scheduled_retry") {
    return {
      kind: "scheduled",
      badgeLabel: effectiveRetryReason === "provider_limit_wait"
        ? "Provider usage limit"
        : effectiveRetryReason === "ai_connection_pool_wait"
          ? "Pool exhausted"
          : isMaxTurnContinuation
            ? "Continuation scheduled"
            : "Retry scheduled",
      tone: uiStyle("border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-300", brandChipBadge.blue),
      detail: joinFragments([attemptLabel, reasonLabel]),
      secondary: dueAt
        ? `${isMaxTurnContinuation ? "Next continuation" : "Next retry"} ${dueAt}`
        : `${isMaxTurnContinuation ? "Next continuation" : "Next retry"} pending schedule`,
      retryOfRunId,
    };
  }

  if (exhaustedReason) {
    return {
      kind: "exhausted",
      badgeLabel: isMaxTurnContinuation ? "Continuation exhausted" : "Retry exhausted",
      tone: uiStyle("border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300", brandChipBadge.amber),
      detail: joinFragments([attemptLabel, reasonLabel, "Automatic retries exhausted"]),
      secondary: exhaustedReason.includes("Manual intervention required")
        ? exhaustedReason
        : `${exhaustedReason} Manual intervention required.`,
      retryOfRunId,
    };
  }

  return {
    kind: "attempted",
    badgeLabel: isMaxTurnContinuation ? "Continued run" : "Retried run",
    tone: uiStyle("border-slate-500/20 bg-slate-500/10 text-slate-700 dark:text-slate-300", brandChipBadge.gray),
    detail: joinFragments([attemptLabel, reasonLabel]),
    secondary: null,
    retryOfRunId,
  };
}
