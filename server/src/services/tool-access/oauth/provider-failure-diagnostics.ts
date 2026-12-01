export type OAuthProviderFailureOperation = "dynamic_client_registration";

export interface OAuthProviderFailureDiagnostics {
  operation: OAuthProviderFailureOperation;
  httpStatus: number;
  providerError: string | null;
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
 * A registration endpoint that refuses Paperclip's callback URL with 400
 * `invalid_redirect_uri` is applying its own redirect policy, such as an
 * allowlist of approved clients or an HTTPS rule. Paperclip only sends a
 * callback it built from a trusted origin, so it cannot change that answer;
 * the person already gets remediation copy. Other registration 400s, such as
 * `invalid_client_metadata` or an unrecognized code, can mean Paperclip sent
 * bad metadata and stay reportable.
 */
export function isExpectedOAuthProviderFailure(error: unknown): boolean {
  const diagnostics = oauthProviderFailureDiagnosticsFor(error);
  return diagnostics?.operation === "dynamic_client_registration"
    && diagnostics.httpStatus === 400
    && diagnostics.providerError === "invalid_redirect_uri";
}
