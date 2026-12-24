import { HttpError } from "../../errors.js";

export const SLACK_UNCERTAIN_ERROR_CODES = new Set([
  "slack_operation_rejected",
  "slack_transport_uncertain",
  "slack_http_error",
  "slack_internal_error",
  "slack_fatal_error",
  "slack_unknown_error",
  "slack_request_timeout",
  "slack_service_unavailable",
  "slack_delivery_uncertain",
  "slack_delivery_processing",
]);

/**
 * Explicit allowlist of Slack error codes thrown before any Slack Web API
 * transport write occurs. Any code not in this set defaults to uncertain when
 * no durable `chat_actions` receipt exists so recovery fencing fails safe.
 */
export const SLACK_DEFINITE_PREFLIGHT_REJECTION_CODES = new Set([
  "slack_write_requires_standard_mode",
  "slack_approval_required",
  "slack_private_research_boundary",
  "slack_bot_self_invite_forbidden",
  "slack_authorization_changed",
  "slack_not_bot_message",
  "slack_dm_disabled",
  "slack_user_inactive",
  "slack_other_user_dm_forbidden",
  "slack_membership_lookup_limit",
  "slack_user_not_in_channel",
  "slack_channel_archived",
  "slack_external_channel_not_allowed",
  "slack_channel_responses_disabled",
  "slack_bot_not_in_channel",
  "slack_channel_not_accessible",
  "slack_channel_not_found",
  "slack_not_in_channel",
  "slack_rate_limited",
  "slack_missing_scope",
]);

export function isDefiniteSlackPreflightRejectionCode(
  code: string | null | undefined,
): boolean {
  return typeof code === "string" && SLACK_DEFINITE_PREFLIGHT_REJECTION_CODES.has(code);
}

export function isDefiniteSlackWriteError(error: unknown): boolean {
  if (!(error instanceof HttpError)) return false;
  if (error.status === 403 || error.status === 429) return true;
  const details =
    error.details && typeof error.details === "object" && !Array.isArray(error.details)
      ? (error.details as Record<string, unknown>)
      : {};
  return (
    typeof details.code === "string" &&
    !SLACK_UNCERTAIN_ERROR_CODES.has(details.code)
  );
}
