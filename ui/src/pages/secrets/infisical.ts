const REF_PREFIX = "infisical://";

/** Plain setup steps shown wherever Infisical is not set up on the server. */
export const INFISICAL_SETUP_STEPS = [
  "In Infisical, create a Machine Identity with Universal Auth and read access to the project and environment.",
  "Put the five INFISICAL_* values in the Paperclip instance .env: INFISICAL_SITE_URL, INFISICAL_CLIENT_ID, INFISICAL_CLIENT_SECRET, INFISICAL_PROJECT_ID, INFISICAL_ENVIRONMENT.",
  "Restart Paperclip.",
] as const;

/**
 * "<path>/<KEY>" for an Infisical reference such as
 * "infisical://<project>/<environment>/finance/MERCURY_API_TOKEN" → "/finance/MERCURY_API_TOKEN".
 */
export function infisicalDisplayPath(externalRef: string | null | undefined): string | null {
  const ref = externalRef?.trim();
  if (!ref?.startsWith(REF_PREFIX)) return null;
  const parts = ref.slice(REF_PREFIX.length).split("/").filter(Boolean);
  if (parts.length < 3) return null;
  return `/${parts.slice(2).join("/")}`;
}

/** "From Infisical · /finance/MERCURY_API_TOKEN" for a linked Infisical secret. */
export function infisicalOriginLabel(externalRef: string | null | undefined): string | null {
  const path = infisicalDisplayPath(externalRef);
  return path ? `From Infisical · ${path}` : null;
}
