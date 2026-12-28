export type OAuthProviderFailureOperation = "dynamic_client_registration";

export type OAuthProviderResponseBody =
  | "oauth_error"
  | "error_unusable"
  | "json_without_error"
  | "json_not_object"
  | "not_json"
  | "empty";

export type OAuthProviderResponseContentType = "json" | "html" | "text" | "other" | "none";

export interface OAuthProviderFailureDiagnostics {
  operation: OAuthProviderFailureOperation;
  httpStatus: number;
  providerError: string | null;
  responseBody?: OAuthProviderResponseBody;
  responseContentType?: OAuthProviderResponseContentType;
  connector?: string;
}

const recorded = new WeakMap<Error, Readonly<OAuthProviderFailureDiagnostics>>();

export function recordOAuthProviderFailure<T extends Error>(error: T, diagnostics: OAuthProviderFailureDiagnostics): T {
  recorded.set(error, Object.freeze({ ...diagnostics }));
  return error;
}

export function oauthProviderFailureDiagnosticsFor(error: unknown): Readonly<OAuthProviderFailureDiagnostics> | null {
  return error instanceof Error ? recorded.get(error) ?? null : null;
}

/**
 * The recorded provider failure as bounded error-report tags and context, or
 * `null` when the error carries none. Every value is a status, an allowlisted
 * RFC 7591 error code, an enumerated classification, or a connector label.
 */
export function oauthProviderFailureReportDiagnostics(error: unknown): {
  tags: Record<string, string>;
  contexts: { oauth_provider_failure: Readonly<OAuthProviderFailureDiagnostics> };
} | null {
  const diagnostics = oauthProviderFailureDiagnosticsFor(error);
  if (!diagnostics) return null;
  return {
    tags: {
      oauth_operation: diagnostics.operation,
      oauth_provider_status: String(diagnostics.httpStatus),
      ...(diagnostics.providerError ? { oauth_provider_error: diagnostics.providerError } : {}),
      ...(diagnostics.responseBody ? { oauth_provider_response: diagnostics.responseBody } : {}),
      ...(diagnostics.responseContentType ? { oauth_provider_content_type: diagnostics.responseContentType } : {}),
      ...(diagnostics.connector ? { oauth_connector: diagnostics.connector } : {}),
    },
    contexts: { oauth_provider_failure: { ...diagnostics } },
  };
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
