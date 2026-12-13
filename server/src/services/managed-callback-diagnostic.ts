import { HttpError } from "../errors.js";
import { PaperclipCloudConnectorError } from "./paperclip-cloud-connector.js";

export type ManagedCallbackStage =
  | "state_validation" | "connection_lookup" | "provider_response"
  | "claim_identifier" | "connector_availability" | "profile_validation"
  | "claim" | "offline_access" | "github_metadata" | "authorizing_user"
  | "credential_persistence" | "webhook_binding" | "catalog_refresh"
  | "recommended_defaults" | "result";

const SAFE_STAGES = new Set([
  "state_validation", "connection_lookup", "provider_response", "claim_identifier",
  "connector_availability", "profile_validation", "claim", "offline_access",
  "github_metadata", "authorizing_user", "credential_persistence", "webhook_binding",
  "catalog_refresh", "recommended_defaults", "result",
]);
const SAFE_CODES = new Set([
  "oauth_authorization_denied", "paperclip_cloud_connector_failed",
  "paperclip_cloud_connector_unavailable", "oauth_refresh_missing",
  "oauth_reauthorization_required", "github_access_check_failed",
  "github_bad_response", "github_installation_required",
  "CONNECTOR_MIGRATION_REQUIRED", "CONNECTOR_UNAVAILABLE",
  "CONNECTOR_REQUEST_FAILED", "CONNECTOR_BAD_RESPONSE",
  "CONNECTOR_BINDING_MISMATCH", "REAUTHORIZATION_REQUIRED",
]);

/** Closed projection: never log exceptions, credentials, claims, states or URLs. */
export function managedCallbackFailureDiagnostic(stage: ManagedCallbackStage, error: unknown) {
  const knownError = error instanceof HttpError || error instanceof PaperclipCloudConnectorError;
  const details = error instanceof HttpError && error.details && typeof error.details === "object"
    ? error.details as Record<string, unknown> : null;
  const code = error instanceof PaperclipCloudConnectorError ? error.code : details?.code;
  const status = knownError ? error.status : undefined;
  return {
    event: "managed_connector_callback_failed",
    stage: SAFE_STAGES.has(stage) ? stage : "result",

    code: typeof code === "string" && SAFE_CODES.has(code) ? code : "unclassified",
    ...(typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599
      ? { status } : {}),
  };
}

/** Keep the original failure for its existing caller; report only the projection. */
export async function withManagedCallbackDiagnostic<T>(
  operation: () => Promise<T>,
  stage: () => ManagedCallbackStage,
  report: (diagnostic: ReturnType<typeof managedCallbackFailureDiagnostic>) => void,
): Promise<T> {
  try { return await operation(); }
  catch (error) {
    // A diagnostic sink must not replace the failure or change callback recovery.
    try { report(managedCallbackFailureDiagnostic(stage(), error)); } catch {}
    throw error;
  }
}
