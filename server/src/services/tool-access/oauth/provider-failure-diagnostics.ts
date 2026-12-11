export type OAuthProviderFailureOperation = "dynamic_client_registration";

export type OAuthProviderResponseBody =
  | "oauth_error"
  | "error_unusable"
  | "json_without_error"
  | "json_not_object"
  | "not_json"
  | "empty";

export type OAuthProviderResponseContentType = "json" | "html" | "text" | "other" | "none";

/**
 * Allowlisted labels for a successful registration whose client metadata
 * Paperclip cannot use. Only fixed enum values are recorded: never the
 * provider's redirect URIs, client material or other free-form text.
 */
export type OAuthDcrInvalidField =
  | "client_id"
  | "client_secret"
  | "redirect_uris"
  | "grant_types"
  | "response_types"
  | "token_endpoint_auth_method"
  | "client_id_issued_at"
  | "client_secret_expires_at"
  | "other";

export type OAuthDcrInvalidReason =
  | "missing"
  | "invalid_string"
  | "invalid_array"
  | "registered_value_mismatch"
  | "invalid_timestamp"
  | "client_secret_missing"
  | "other";

export type OAuthDcrAuthMethodLabel =
  | "none"
  | "client_secret_basic"
  | "client_secret_post"
  | "private_key_jwt"
  | "client_secret_jwt"
  | "tls_client_auth"
  | "self_signed_tls_client_auth"
  | "omitted"
  | "other";

export interface OAuthDcrResponseInvalidDiagnostics {
  field: OAuthDcrInvalidField;
  reason: OAuthDcrInvalidReason;
  requestedAuthMethod: OAuthDcrAuthMethodLabel;
  registeredAuthMethod: OAuthDcrAuthMethodLabel;
}

export interface OAuthProviderFailureDiagnostics {
  operation: OAuthProviderFailureOperation;
  httpStatus: number;
  providerError: string | null;
  responseBody?: OAuthProviderResponseBody;
  responseContentType?: OAuthProviderResponseContentType;
  connector?: string;
  dcrResponseInvalid?: OAuthDcrResponseInvalidDiagnostics;
}

const DCR_INVALID_FIELDS: ReadonlySet<string> = new Set<OAuthDcrInvalidField>([
  "client_id",
  "client_secret",
  "redirect_uris",
  "grant_types",
  "response_types",
  "token_endpoint_auth_method",
  "client_id_issued_at",
  "client_secret_expires_at",
]);

const DCR_INVALID_REASONS: ReadonlySet<string> = new Set<OAuthDcrInvalidReason>([
  "missing",
  "invalid_string",
  "invalid_array",
  "registered_value_mismatch",
  "invalid_timestamp",
  "client_secret_missing",
]);

const DCR_AUTH_METHODS: ReadonlySet<string> = new Set<OAuthDcrAuthMethodLabel>([
  "none",
  "client_secret_basic",
  "client_secret_post",
  "private_key_jwt",
  "client_secret_jwt",
  "tls_client_auth",
  "self_signed_tls_client_auth",
]);

export function oauthDcrAuthMethodLabel(value: unknown): OAuthDcrAuthMethodLabel {
  if (value === undefined || value === null) return "omitted";
  return typeof value === "string" && DCR_AUTH_METHODS.has(value)
    ? (value as OAuthDcrAuthMethodLabel)
    : "other";
}

export function oauthDcrResponseInvalidDiagnostics(input: {
  field: unknown;
  reason: unknown;
  requestedAuthMethod: unknown;
  registeredAuthMethod: unknown;
}): OAuthDcrResponseInvalidDiagnostics {
  return {
    field: typeof input.field === "string" && DCR_INVALID_FIELDS.has(input.field)
      ? (input.field as OAuthDcrInvalidField)
      : "other",
    reason: typeof input.reason === "string" && DCR_INVALID_REASONS.has(input.reason)
      ? (input.reason as OAuthDcrInvalidReason)
      : "other",
    requestedAuthMethod: oauthDcrAuthMethodLabel(input.requestedAuthMethod),
    registeredAuthMethod: oauthDcrAuthMethodLabel(input.registeredAuthMethod),
  };
}

const recorded = new WeakMap<Error, Readonly<OAuthProviderFailureDiagnostics>>();

export function recordOAuthProviderFailure<T extends Error>(error: T, diagnostics: OAuthProviderFailureDiagnostics): T {
  recorded.set(error, Object.freeze({
    ...diagnostics,
    ...(diagnostics.dcrResponseInvalid
      ? { dcrResponseInvalid: Object.freeze({ ...diagnostics.dcrResponseInvalid }) }
      : {}),
  }));
  return error;
}

export function oauthProviderFailureDiagnosticsFor(error: unknown): Readonly<OAuthProviderFailureDiagnostics> | null {
  return error instanceof Error ? recorded.get(error) ?? null : null;
}

export function addOAuthProviderFailureConnector(error: unknown, connector: string): void {
  const diagnostics = oauthProviderFailureDiagnosticsFor(error);
  if (!diagnostics) return;
  recordOAuthProviderFailure(error as Error, { ...diagnostics, connector });
}

export function classifyOAuthProviderResponseBody(text: string): OAuthProviderResponseBody {
  if (!text.trim()) return "empty";
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "not_json";
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "json_not_object";
  if (!("error" in parsed)) return "json_without_error";
  const value = (parsed as Record<string, unknown>).error;
  return typeof value === "string" && value.length > 0 ? "oauth_error" : "error_unusable";
}

export function classifyOAuthProviderContentType(value: string | null): OAuthProviderResponseContentType {
  const mediaType = value?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!mediaType) return "none";
  if (mediaType === "application/json" || mediaType.endsWith("+json")) return "json";
  if (mediaType === "text/html" || mediaType === "application/xhtml+xml") return "html";
  if (mediaType.startsWith("text/")) return "text";
  return "other";
}

export function isExpectedOAuthProviderFailure(error: unknown): boolean {
  const diagnostics = oauthProviderFailureDiagnosticsFor(error);
  return diagnostics?.operation === "dynamic_client_registration"
    && diagnostics.httpStatus === 400
    && diagnostics.providerError === "invalid_redirect_uri";
}
