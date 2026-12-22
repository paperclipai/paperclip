export type ParsedManualOAuthCodeInput =
  | {
      ok: true;
      code: string | null;
      state: string;
      error: string | null;
      iss: string | null;
    }
  | {
      ok: false;
      reason: "empty" | "missing_state" | "state_mismatch" | "missing_code" | "invalid_url";
      message: string;
    };

const QUERY_PARAM_LIKE_PATTERN = /(?:^|&)(?:code|state|error|iss)=/i;

function parseParams(
  params: URLSearchParams,
  fallbackState: string | null,
): ParsedManualOAuthCodeInput {
  const code = params.get("code")?.trim() || null;
  const error = params.get("error")?.trim() || null;
  const iss = params.get("iss")?.trim() || null;
  const urlState = params.get("state")?.trim() || null;

  if (urlState && fallbackState && urlState !== fallbackState) {
    return {
      ok: false,
      reason: "state_mismatch",
      message:
        "That callback URL belongs to a different sign-in attempt. Paste the URL from the current sign-in window or try again.",
    };
  }

  const state = urlState || fallbackState;
  if (!state) {
    return {
      ok: false,
      reason: "missing_state",
      message: "Paste the full callback URL or start sign-in again.",
    };
  }

  if (!code && !error) {
    return {
      ok: false,
      reason: "missing_code",
      message:
        "That callback URL doesn’t include an authorization code. Copy the full address from the browser after approving access.",
    };
  }

  return { ok: true, code, state, error, iss };
}

/**
 * Parse a user-pasted OAuth completion value: either a full callback URL
 * (`https://.../api/tools/oauth/callback?code=...&state=...&iss=...`), a query
 * string (`?code=...&state=...`), or a raw authorization code bound to the
 * active sign-in `fallbackState`.
 */
export function parseManualOAuthCodeInput(
  rawInput: string,
  fallbackState?: string | null,
): ParsedManualOAuthCodeInput {
  const trimmed = rawInput.trim();
  const normalizedFallbackState = fallbackState?.trim() || null;
  if (!trimmed) {
    return {
      ok: false,
      reason: "empty",
      message: "Paste the authorization code or callback URL to continue.",
    };
  }

  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return {
        ok: false,
        reason: "invalid_url",
        message: "That doesn’t look like a valid callback URL. Copy the full address from the browser and try again.",
      };
    }
    return parseParams(parsed.searchParams, normalizedFallbackState);
  }

  if (trimmed.startsWith("?") || QUERY_PARAM_LIKE_PATTERN.test(trimmed)) {
    const queryWithoutHash = trimmed.split("#", 1)[0] ?? trimmed;
    const query = queryWithoutHash.startsWith("?")
      ? queryWithoutHash.slice(1)
      : queryWithoutHash;
    return parseParams(new URLSearchParams(query), normalizedFallbackState);
  }

  if (!normalizedFallbackState) {
    return {
      ok: false,
      reason: "missing_state",
      message: "Paste the full callback URL or start sign-in again.",
    };
  }

  return {
    ok: true,
    code: trimmed,
    state: normalizedFallbackState,
    error: null,
    iss: null,
  };
}
