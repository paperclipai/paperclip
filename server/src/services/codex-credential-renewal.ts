export const CODEX_CREDENTIAL_RENEWAL_WINDOW_MS = 24 * 60 * 60 * 1000;

export function codexCredentialNeedsRenewal(value: string, now = Date.now()) {
  try {
    const token = (JSON.parse(value) as { tokens?: { access_token?: unknown } }).tokens?.access_token;
    if (typeof token !== "string") return false;
    const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { exp?: unknown; iat?: unknown };
    if (typeof claims.exp !== "number") return false;
    const lifetime = typeof claims.iat === "number" && claims.exp > claims.iat ? (claims.exp - claims.iat) * 1000 : Infinity;
    return claims.exp * 1000 - now < Math.min(CODEX_CREDENTIAL_RENEWAL_WINDOW_MS, lifetime / 2);
  } catch {
    return false;
  }
}
