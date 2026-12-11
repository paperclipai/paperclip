import {
  extractCompanyPrefixFromPath,
  normalizeCompanyPrefix,
  toCompanyRelativePath,
} from "./company-routes";
import { DASHBOARD_HOME_PATH } from "./company-home";

const GLOBAL_SEGMENTS = new Set(["auth", "invite", "board-claim", "cli-auth", "docs"]);

export function isRememberableCompanyPath(path: string): boolean {
  const pathname = path.split("?")[0] ?? "";
  const segments = pathname.split("/").filter(Boolean);
  if (segments.length === 0) return true;
  const [root] = segments;
  if (GLOBAL_SEGMENTS.has(root!)) return false;
  return true;
}

function findCompanyByPrefix<T extends { id: string; issuePrefix: string }>(params: {
  companies: T[];
  companyPrefix: string;
}): T | null {
  const normalizedPrefix = normalizeCompanyPrefix(params.companyPrefix);
  return params.companies.find((company) => normalizeCompanyPrefix(company.issuePrefix) === normalizedPrefix) ?? null;
}

export function getRememberedPathOwnerCompanyId<T extends { id: string; issuePrefix: string }>(params: {
  companies: T[];
  pathname: string;
  fallbackCompanyId: string | null;
}): string | null {
  const routeCompanyPrefix = extractCompanyPrefixFromPath(params.pathname);
  if (!routeCompanyPrefix) {
    return params.fallbackCompanyId;
  }

  return findCompanyByPrefix({
    companies: params.companies,
    companyPrefix: routeCompanyPrefix,
  })?.id ?? null;
}

export function sanitizeRememberedPathForCompany(params: {
  path: string | null | undefined;
  companyPrefix: string;
  /** Company-relative fallback when nothing usable was remembered (see `lib/company-home`). */
  homePath?: string;
}): string {
  const homePath = params.homePath ?? DASHBOARD_HOME_PATH;
  const relativePath = params.path ? toCompanyRelativePath(params.path) : homePath;
  if (!isRememberableCompanyPath(relativePath)) {
    return homePath;
  }

  const pathname = relativePath.split("?")[0] ?? "";
  const segments = pathname.split("/").filter(Boolean);
  const [root, entityId] = segments;
  if (root === "issues" && entityId) {
    const identifierMatch = /^([A-Za-z]+)-\d+$/.exec(entityId);
    if (
      identifierMatch &&
      normalizeCompanyPrefix(identifierMatch[1] ?? "") !== normalizeCompanyPrefix(params.companyPrefix)
    ) {
      return homePath;
    }
  }

  return relativePath;
}

const COMPANY_PATHS_STORAGE_KEY = "paperclip.companyPaths";

export function readRememberedCompanyPaths(): Record<string, string> {
  try {
    const raw = localStorage?.getItem(COMPANY_PATHS_STORAGE_KEY);
    if (raw) return JSON.parse(raw);
  } catch {
    /* ignore */
  }
  return {};
}

/**
 * Best-effort: page memory is a convenience, so a write must never break the page.
 * WebKit exposes `localStorage` as null when storage is blocked or the page is no
 * longer the active document (for example during pagehide), and writes can throw
 * when storage is full or denied.
 */
export function rememberCompanyPath(companyId: string, path: string): void {
  try {
    if (!localStorage) return;
    const paths = readRememberedCompanyPaths();
    paths[companyId] = path;
    localStorage.setItem(COMPANY_PATHS_STORAGE_KEY, JSON.stringify(paths));
  } catch {
    // Keep navigating without remembering this page.
  }
}
