/**
 * Safe host-neutral URL helpers for external navigation, sign-in handoff, and
 * sign-out redirects supplied via `HealthStatus` or `POST /api/auth/sign-out`.
 */

export function sanitizeExternalHttpUrl(rawUrl: string | null | undefined): string | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

export function sanitizeSameOriginRedirectPath(rawPath: string | null | undefined): string | null {
  const trimmed = rawPath?.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || /[\\\x00-\x20]/.test(trimmed)) {
    return null;
  }
  try {
    const url = new URL(trimmed, "https://tenant.invalid");
    if (url.origin !== "https://tenant.invalid" || url.pathname.startsWith("//")) return null;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return null;
  }
}

export function sanitizeExternalSignOutTarget(rawTarget: string | null | undefined): string | null {
  const trimmed = rawTarget?.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/")) {
    return sanitizeSameOriginRedirectPath(trimmed);
  }
  return sanitizeExternalHttpUrl(trimmed);
}

/** Keep auth return targets inside the tenant, and never return to the login form. */
export function tenantSignInReturnPath(path: string): string {
  if (!path.startsWith("/") || path.startsWith("//") || /[\\\x00-\x20]/.test(path)) return "/";
  const url = new URL(path, "https://tenant.invalid");
  if (url.pathname.startsWith("//")) return "/";
  if (url.pathname.replace(/\/+$/, "") === "/auth") return "/";
  return `${url.pathname}${url.search}${url.hash}`;
}

/** Appends a sanitized in-tenant `returnTo` query parameter to an external sign-in URL. */
export function buildExternalSignInUrl(
  baseUrl: string | null | undefined,
  returnTo: string,
): string | null {
  const safeBase = sanitizeExternalHttpUrl(baseUrl);
  if (!safeBase) return null;
  const url = new URL(safeBase);
  url.searchParams.set("returnTo", tenantSignInReturnPath(returnTo));
  return url.toString();
}
