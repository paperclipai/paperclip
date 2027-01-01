import { HttpError } from "../../errors.js";

export const MICROSOFT_TEAMS_UNCERTAIN_ERROR_CODES = new Set([
  "teams_operation_rejected",
  "teams_transport_uncertain",
  "teams_http_error",
  "teams_internal_error",
  "teams_unknown_error",
  "teams_request_timeout",
  "teams_service_unavailable",
  "teams_delivery_uncertain",
  "teams_delivery_processing",
  "teams_invalid_response",
  "teams_response_too_large",
]);

/**
 * Explicit allowlist of Microsoft Teams error codes thrown before any Bot
 * Framework Connector transport write occurs. Any code not in this set
 * defaults to uncertain when no durable `chat_actions` receipt exists so
 * recovery fencing fails safe.
 */
export const MICROSOFT_TEAMS_DEFINITE_PREFLIGHT_REJECTION_CODES = new Set([
  "teams_write_requires_standard_mode",
  "teams_approval_required",
  "teams_private_research_boundary",
  "teams_cross_channel_private_research_forbidden",
  "teams_authorization_changed",
  "teams_not_bot_message",
  "teams_dm_disabled",
  "teams_group_chat_responses_disabled",
  "teams_channel_responses_disabled",
  "teams_upload_requires_personal_dm",
  "teams_other_user_dm_forbidden",
  "teams_anonymous_user_forbidden",
  "teams_tenant_mismatch",
  "teams_guest_restricted",
  "teams_membership_lookup_limit",
  "teams_user_not_in_conversation",
  "teams_bot_not_in_conversation",
  "teams_conversation_not_accessible",
  "teams_untrusted_service_url",
  "teams_credentials_rejected",
  "teams_auth_unavailable",
  "teams_connector_unavailable",
  "teams_rate_limited",
  "teams_rsc_permission_missing",
  "teams_attachment_invalid",
]);

export function isDefiniteMicrosoftTeamsPreflightRejectionCode(
  code: string | null | undefined,
): boolean {
  return (
    typeof code === "string" &&
    MICROSOFT_TEAMS_DEFINITE_PREFLIGHT_REJECTION_CODES.has(code)
  );
}

export function isDefiniteMicrosoftTeamsWriteError(error: unknown): boolean {
  if (!(error instanceof HttpError)) return false;
  if (error.status === 403 || error.status === 429) return true;
  const details =
    error.details &&
    typeof error.details === "object" &&
    !Array.isArray(error.details)
      ? (error.details as Record<string, unknown>)
      : {};
  return (
    typeof details.code === "string" &&
    !MICROSOFT_TEAMS_UNCERTAIN_ERROR_CODES.has(details.code)
  );
}
