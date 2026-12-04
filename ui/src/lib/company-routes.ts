const BOARD_ROUTE_ROOTS = new Set([
  "dashboard",
  "responsibilities",
  "companies",
  "company",
  "skills",
  "teams-catalog",
  "org",
  "agents",
  "chats",
  "apps",
  "plugins",
  "projects",
  "workspaces",
  "execution-workspaces",
  "issues",
  "tasks",
  "routines",
  "goals",
  "artifacts",
  "tools",
  "approvals",
  "costs",
  "usage",
  "activity",
  "audit",
  "decisions",
  "inbox",
  "board-chat",
  "artifacts",
  "u",
  "design-guide",
  "search",
  "settings",
  "timeline",
  "cases",
  "status",
]);

const GLOBAL_ROUTE_ROOTS = new Set(["auth", "invite", "board-claim", "cli-auth", "mcp-connect", "dot-connect", "assistant-connections", "docs", "instance"]);

export function normalizeCompanyPrefix(prefix: string): string {
  return prefix.trim().toUpperCase();
}

function splitPath(path: string): { pathname: string; search: string; hash: string } {
  const match = path.match(/^([^?#]*)(\?[^#]*)?(#.*)?$/);
  return {
    pathname: match?.[1] ?? path,
    search: match?.[2] ?? "",
    hash: match?.[3] ?? "",
  };
}

function getRootSegment(pathname: string): string | null {
  const segment = pathname.split("/").filter(Boolean)[0];
  return segment ?? null;
}

export function isGlobalPath(pathname: string): boolean {
  if (pathname === "/") return true;
  const root = getRootSegment(pathname);
  if (!root) return true;
  return GLOBAL_ROUTE_ROOTS.has(root.toLowerCase());
}

export function isBoardPathWithoutPrefix(pathname: string): boolean {
  const root = getRootSegment(pathname);
  if (!root) return false;
  return BOARD_ROUTE_ROOTS.has(root.toLowerCase());
}

export function extractCompanyPrefixFromPath(pathname: string): string | null {
  const segments = pathname.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  const first = segments[0]!.toLowerCase();
  if (GLOBAL_ROUTE_ROOTS.has(first)) return null;
  const companyTaskPath = first !== "issues" && segments[1]?.toLowerCase() === "issues";
  if (BOARD_ROUTE_ROOTS.has(first) && !companyTaskPath) return null;
  return normalizeCompanyPrefix(segments[0]!);
}

export function applyCompanyPrefix(path: string, companyPrefix: string | null | undefined): string {
  const { pathname, search, hash } = splitPath(path);
  if (!pathname.startsWith("/")) return path;
  if (isGlobalPath(pathname)) return path;
  if (!companyPrefix) return path;

  const prefix = normalizeCompanyPrefix(companyPrefix);
  const activePrefix = extractCompanyPrefixFromPath(pathname);
  if (activePrefix) return path;

  return `/${prefix}${pathname}${search}${hash}`;
}

/**
 * Build a company-prefixed href for an experimental Cases route, e.g.
 * `caseHref("PAP", "PAP-C5")` → `/PAP/cases/PAP-C5`.
 *
 * Falls back to the unprefixed path (still valid via the redirect) when no
 * company is active.
 */
export function caseHref(
  companyPrefix: string | null | undefined,
  ...segments: string[]
): string {
  const suffix = ["cases", ...segments].filter(Boolean).join("/");
  if (!companyPrefix) return `/${suffix}`;
  return `/${normalizeCompanyPrefix(companyPrefix)}/${suffix}`;
}

export function pluginPageHref(
  companyPrefix: string | null | undefined,
  pluginId: string,
  routePath?: string | null,
  slotId?: string | null,
): string {
  const normalizedRoutePath = routePath?.replace(/^\/+|\/+$/g, "");
  const suffix = normalizedRoutePath || `plugins/${encodeURIComponent(pluginId)}`;
  const slotQuery = slotId ? `?slot=${encodeURIComponent(slotId)}` : "";
  return companyPrefix ? `/${normalizeCompanyPrefix(companyPrefix)}/${suffix}${slotQuery}` : `/${suffix}${slotQuery}`;
}

export function toCompanyRelativePath(path: string): string {
  const { pathname, search, hash } = splitPath(path);
  const segments = pathname.split("/").filter(Boolean);

  if (segments.length >= 2) {
    const second = segments[1]!.toLowerCase();
    if (!GLOBAL_ROUTE_ROOTS.has(segments[0]!.toLowerCase()) && BOARD_ROUTE_ROOTS.has(second)) {
      return `/${segments.slice(1).join("/")}${search}${hash}`;
    }
  }

  return `${pathname}${search}${hash}`;
}
