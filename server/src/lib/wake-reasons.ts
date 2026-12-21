import { DEFERRED_WAKE_CONTEXT_KEY } from "./queued-comment-context.js";
import { readObject } from "./objects.js";

export const RETRY_FAILED_RUN_WAKE_REASON = "retry_failed_run";
export const TASK_RETRY_WAKE_REASON = "task_retry";
export const ISSUE_RECOVERY_ACTION_RESTORED_WAKE_REASON = "issue_recovery_action_restored";
export const ISSUE_CONTINUATION_NEEDED_WAKE_REASON = "issue_continuation_needed";

export const PERSON_RECOVERY_WAKE_REASONS = new Set([
  RETRY_FAILED_RUN_WAKE_REASON,
  TASK_RETRY_WAKE_REASON,
  ISSUE_RECOVERY_ACTION_RESTORED_WAKE_REASON,
]);

const PERSON_RECOVERY_WAKE_MARKERS = [
  "manualUserWake",
  "taskRetry",
  "recoveryActionId",
  "resumeIntent",
  "interruptedRunId",
  "taskRetryRequestId",
  "failedRunId",
] as const;

function acceptedConnectionRepair(
  payload: Record<string, unknown>,
  context: Record<string, unknown>,
): boolean {
  // Only an acceptance that repairs provider authentication counts as a
  // person-requested recovery. wakeConnectionIntentAfterResolution stamps
  // repairsProviderAuthentication into the wake payload when the resolved
  // intent has purpose "ai" and forceFreshSession into the context snapshot;
  // tool and channel acceptances carry refreshTools instead.
  return (
    (payload.interactionId != null || context.interactionId != null)
    && (payload.interactionKind ?? context.interactionKind) === "connection_intent"
    && (payload.interactionStatus ?? context.interactionStatus) === "accepted"
    && (
      payload.repairsProviderAuthentication === true
      || context.repairsProviderAuthentication === true
      || payload.forceFreshSession === true
      || context.forceFreshSession === true
    )
  );
}

/** True when this wake's recovery classification rests on a connection-repair stamp. */
export function isConnectionRepairWakeup(request: {
  payload?: Record<string, unknown> | null;
}): boolean {
  const payload = readObject(request.payload) ?? {};
  const context = readObject(payload[DEFERRED_WAKE_CONTEXT_KEY]) ?? {};
  return acceptedConnectionRepair(payload, context);
}

/**
 * The run whose AI-authentication failure the accepted connection repaired,
 * stamped beside the repair conclusion so gates can re-derive it against the
 * agent's current failure instead of trusting the delivery-time booleans.
 */
export function connectionRepairSourceRunId(request: {
  payload?: Record<string, unknown> | null;
}): string | null {
  const payload = readObject(request.payload) ?? {};
  const context = readObject(payload[DEFERRED_WAKE_CONTEXT_KEY]) ?? {};
  const value = payload.repairSourceRunId ?? context.repairSourceRunId;
  return typeof value === "string" && value.length > 0 ? value : null;
}

// Approval-resolution wakes are deliberately not person-requested recovery.
// Resolving an approval answers the agent's pending request; it does not
// repair the failure that errored the agent, so the wake must not waive the
// claim or execution-start gates. The wake still queues for a healthy agent
// and stays deferred behind an errored one until a repair-directed action
// clears the error. This also holds on the review-path leg, where the woken
// agent is the assignee of a linked issue and can be a different agent than
// the one that requested the approval.
export function isPersonRecoveryWakeup(request: {
  requestedByActorType?: string | null;
  reason?: string | null;
  payload?: Record<string, unknown> | null;
}): boolean {
  if (request.requestedByActorType !== "user") return false;
  const payload = readObject(request.payload) ?? {};
  const context = readObject(payload[DEFERRED_WAKE_CONTEXT_KEY]) ?? {};
  if (payload.slackBoardComment === true || context.slackBoardComment === true) {
    return false;
  }
  return (
    PERSON_RECOVERY_WAKE_REASONS.has(request.reason ?? "") ||
    acceptedConnectionRepair(payload, context) ||
    PERSON_RECOVERY_WAKE_MARKERS.some(
      (key) => payload[key] != null || context[key] != null,
    )
  );
}

const ERRORED_AGENT_CONTINUATION_WAKE_REASONS = new Set([
  ISSUE_RECOVERY_ACTION_RESTORED_WAKE_REASON,
  ISSUE_CONTINUATION_NEEDED_WAKE_REASON,
]);

export function isErroredAgentRecoveryWakeup(request: {
  requestedByActorType?: string | null;
  reason?: string | null;
  payload?: Record<string, unknown> | null;
}): boolean {
  if (isPersonRecoveryWakeup(request)) return true;
  const payload = readObject(request.payload) ?? {};
  const context = readObject(payload[DEFERRED_WAKE_CONTEXT_KEY]) ?? {};
  if (payload.slackBoardComment === true || context.slackBoardComment === true) {
    return false;
  }
  return (
    ERRORED_AGENT_CONTINUATION_WAKE_REASONS.has(request.reason ?? "") ||
    readObject(payload.executionWait)?.recoveryActionId != null ||
    PERSON_RECOVERY_WAKE_MARKERS.some(
      (key) => payload[key] != null || context[key] != null,
    )
  );
}
