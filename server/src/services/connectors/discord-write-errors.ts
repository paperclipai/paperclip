import { HttpError } from "../../errors.js";

export const DISCORD_UNCERTAIN_ERROR_CODES = new Set([
  "discord_operation_rejected",
  "discord_transport_uncertain",
  "discord_http_error",
  "discord_internal_error",
  "discord_unknown_error",
  "discord_request_timeout",
  "discord_service_unavailable",
  "discord_delivery_uncertain",
  "discord_delivery_processing",
  "discord_invalid_response",
  "discord_response_too_large",
]);

/**
 * Explicit allowlist of Discord error codes thrown before any Discord REST
 * transport write occurs. Any code not in this set defaults to uncertain when
 * no durable `chat_actions` receipt exists so recovery fencing fails safe.
 */
export const DISCORD_DEFINITE_PREFLIGHT_REJECTION_CODES = new Set([
  "discord_write_requires_standard_mode",
  "discord_approval_required",
  "discord_private_research_boundary",
  "discord_cross_channel_private_research_forbidden",
  "discord_authorization_changed",
  "discord_not_bot_message",
  "discord_dm_disabled",
  "discord_channel_responses_disabled",
  "discord_other_user_dm_forbidden",
  "discord_guild_mismatch",
  "discord_bot_not_in_guild",
  "discord_requester_not_in_guild",
  "discord_bot_missing_permissions",
  "discord_requester_missing_permissions",
  "discord_requester_not_in_private_thread",
  "discord_channel_not_accessible",
  "discord_credentials_rejected",
  "discord_rate_limited",
  "discord_attachment_invalid",
  "discord_preflight_failed",
]);

export function isDefiniteDiscordPreflightRejectionCode(
  code: string | null | undefined,
): boolean {
  return (
    typeof code === "string" &&
    DISCORD_DEFINITE_PREFLIGHT_REJECTION_CODES.has(code)
  );
}

export function isDefiniteDiscordWriteError(error: unknown): boolean {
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
    !DISCORD_UNCERTAIN_ERROR_CODES.has(details.code)
  );
}
