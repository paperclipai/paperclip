const AGENT_URL_KEY_DELIM_RE = /[^a-z0-9]+/g;
const AGENT_URL_KEY_TRIM_RE = /^-+|-+$/g;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuidLike(value: string | null | undefined): boolean {
  if (typeof value !== "string") return false;
  return UUID_RE.test(value.trim());
}

const PG_UUID_INPUT_BODY_RE = /^[0-9a-f]{4}(?:-?[0-9a-f]{4}){7}$/i;

/**
 * Canonicalize every spelling PostgreSQL's uuid_in accepts: 32 hex digits with
 * an optional hyphen after each group of four, optionally wrapped in braces.
 * Returns the canonical lower-case 8-4-4-4-12 form, or null otherwise.
 */
export function canonicalizePostgresUuidInput(
  value: string | null | undefined,
): string | null {
  if (typeof value !== "string") return null;
  const body =
    value.startsWith("{") && value.endsWith("}")
      ? value.slice(1, -1)
      : value;
  if (!PG_UUID_INPUT_BODY_RE.test(body)) return null;
  const hex = body.replace(/-/g, "").toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function normalizeAgentUrlKey(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(AGENT_URL_KEY_DELIM_RE, "-")
    .replace(AGENT_URL_KEY_TRIM_RE, "");
  return normalized.length > 0 ? normalized : null;
}

export function deriveAgentUrlKey(name: string | null | undefined, fallback?: string | null): string {
  return normalizeAgentUrlKey(name) ?? normalizeAgentUrlKey(fallback) ?? "agent";
}
