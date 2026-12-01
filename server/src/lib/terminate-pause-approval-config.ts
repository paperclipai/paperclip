/**
 * Guard config for agent terminate/pause approval enforcement (LOC-48).
 * All values are knobs — change here, never in code.
 */

/** Approval marker matched in issue comment bodies (case-insensitive). */
export const APPROVAL_MARKER = "APPROVED";

/**
 * Return-plan fields required in the approval issue.
 * A plan is complete only when all four fields have non-empty content.
 */
export const RETURN_PLAN_REQUIRED_FIELDS = ["why", "replacement", "when", "how"] as const;

/**
 * Agents exempt from the approval guard (e.g. watchdog bots).
 * Matched against `agent.id`.
 */
export const EXEMPT_AGENT_IDS: string[] = [];

/**
 * Grace period (seconds) after a return-plan due time before
 * the watchdog forces restoration. Set to 0 to restore immediately.
 */
export const WATCHDOG_GRACE_PERIOD_SECONDS = 300; // 5 minutes

/**
 * True to log every terminate/pause attempt (approved or rejected) to
 * the activity log. Keep true for auditability.
 */
export const AUDIT_LOG_ALL_ATTEMPTS = true;

/**
 * Comment body for watchdog restore/reminder actions.
 */
export const WATCHDOG_RESTORE_COMMENT =
  "Watchdog restored agent (return-plan due time passed, grace period expired)";
