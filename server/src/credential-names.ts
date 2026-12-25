const CREDENTIAL_NAME_SUBSTRINGS = [
  "token",
  "secret",
  "password",
  "passwd",
  "cookie",
  "signature",
  "credential",
  "session",
  "authorization",
  "apikey",
  "privatekey",
  "verifier",
] as const;

const CREDENTIAL_NAME_SEGMENTS = new Set(["auth", "key", "jwt", "bearer", "nonce", "sig", "permit"]);

const OAUTH_QUERY_PARAMETER_NAMES = new Set(["code", "state", "claim_id", "ticket"]);

function nameSegments(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function isCredentialNamedKey(name: string): boolean {
  const compact = name.toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (CREDENTIAL_NAME_SUBSTRINGS.some((word) => compact.includes(word))) return true;
  return nameSegments(name).some((segment) => CREDENTIAL_NAME_SEGMENTS.has(segment));
}

export function isCredentialQueryParameter(name: string): boolean {
  return OAUTH_QUERY_PARAMETER_NAMES.has(name.toLowerCase()) || isCredentialNamedKey(name);
}

function decodeParameterName(name: string): string {
  let decoded = name;
  for (let pass = 0; pass < 3; pass += 1) {
    let next: string;
    try {
      next = decodeURIComponent(decoded.replace(/\+/g, " "));
    } catch {
      return decoded;
    }
    if (next === decoded) return decoded;
    decoded = next;
  }
  return decoded;
}

export function redactCredentialQueryParameters(text: string, replacement = "[REDACTED]"): string {
  return text.replace(/([?&#])([\w.~%+-]+)=([^&#\s"'<>]+)/g, (match, separator: string, name: string) =>
    isCredentialQueryParameter(decodeParameterName(name)) ? `${separator}${name}=${replacement}` : match,
  );
}

export function stripSecretBearingUrlParts(value: string): string {
  const suffixStart = value.search(/[?#]/);
  const withoutQueryOrFragment =
    (suffixStart === -1 ? value : value.slice(0, suffixStart))
      .replace(
        /(^|^[a-z][a-z\d+.-]*:\/\/[^/]*)(\/(?:(?:api\/)?invites\/(?![^/]+\/revoke(?:\/|$))|invite\/))[^/]+/i,
        "$1$2[REDACTED]",
      )
      .replace(
        /(^|^[a-z][a-z\d+.-]*:\/\/[^/]*)(\/(?:api\/)?mcp\/foundry-runs\/)(?![0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\/|$))[^/]+/i,
        "$1$2[REDACTED]",
      );

  if (!withoutQueryOrFragment.includes("@")) return withoutQueryOrFragment;
  try {
    const url = new URL(withoutQueryOrFragment);
    if (!url.username && !url.password) return withoutQueryOrFragment;
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    return withoutQueryOrFragment;
  }
}
