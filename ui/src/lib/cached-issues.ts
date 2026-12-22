import type { QueryClient } from "@tanstack/react-query";
import {
  ISSUE_ORIGIN_KINDS,
  ISSUE_STATUSES,
  isPluginOperationIssueOriginKind,
  type Issue,
  type IssueOriginKind,
  type IssueStatus,
} from "@paperclipai/shared";
import { queryKeys } from "./queryKeys";

const ISSUE_DETAIL_PREFIX = ["issues", "detail"] as const;
const VALID_ISSUE_STATUSES = new Set<string>(ISSUE_STATUSES);
const VALID_ISSUE_ORIGIN_KINDS = new Set<string>(ISSUE_ORIGIN_KINDS);

export interface CachedIssueRow {
  id: string;
  companyId: string;
  identifier: string | null;
  title: string;
  status: IssueStatus;
  externalConversationState?: Issue["externalConversationState"];
  originKind?: IssueOriginKind;
  originId?: string | null;
}

export interface CollectCachedIssuesOptions {
  /** Keep scanning past summary entries until originKind/originId are populated when available. */
  includeOrigin?: boolean;
  /** Keep scanning until externalConversationState is populated when available (default: true). */
  includeConversationState?: boolean;
  /** Subkeys under `queryKeys.issues.list(companyId)` (`key[2]`) to skip. */
  excludeListSubkeys?: readonly string[];
}

interface CandidateIssueShape {
  id?: unknown;
  companyId?: unknown;
  identifier?: unknown;
  title?: unknown;
  status?: unknown;
  externalConversationState?: unknown;
  originKind?: unknown;
  originId?: unknown;
}

function isIssueStatus(value: unknown): value is IssueStatus {
  return typeof value === "string" && VALID_ISSUE_STATUSES.has(value);
}

function isIssueOriginKind(value: unknown): value is IssueOriginKind {
  return typeof value === "string" && (VALID_ISSUE_ORIGIN_KINDS.has(value) || isPluginOperationIssueOriginKind(value));
}

function isConversationState(value: unknown): value is Issue["externalConversationState"] {
  return value === "active" || value === "waiting" || value === null;
}

function extractCollections(cached: unknown): readonly unknown[][] {
  if (Array.isArray(cached)) return [cached];
  if (!cached || typeof cached !== "object") return [];
  const container = cached as { issues?: unknown; pages?: unknown };
  if (Array.isArray(container.issues)) return [container.issues];
  if (Array.isArray(container.pages)) {
    const pages: unknown[][] = [];
    for (const page of container.pages) {
      if (Array.isArray(page)) {
        pages.push(page);
      } else if (page && typeof page === "object" && Array.isArray((page as { issues?: unknown }).issues)) {
        pages.push((page as { issues: unknown[] }).issues);
      }
    }
    return pages;
  }
  return [];
}

export function collectCachedIssuesById(
  queryClient: QueryClient,
  companyId: string,
  issueIds: Iterable<string>,
  options?: CollectCachedIssuesOptions,
): Map<string, CachedIssueRow> {
  const found = new Map<string, CachedIssueRow>();
  if (!companyId) return found;

  const wanted = new Set<string>();
  for (const raw of issueIds) {
    const normalized = raw.trim().toLowerCase();
    if (normalized) wanted.add(normalized);
  }
  if (wanted.size === 0) return found;

  const includeOrigin = options?.includeOrigin === true;
  const includeConversationState = options?.includeConversationState ?? true;
  const excludedSubkeys = new Set<string>(["summaries", ...(options?.excludeListSubkeys ?? [])]);
  const needsOrigin = includeOrigin ? new Set(wanted) : null;
  const needsConversationState = includeConversationState ? new Set(wanted) : null;

  const isComplete = () =>
    found.size === wanted.size
    && (!needsOrigin || needsOrigin.size === 0)
    && (!needsConversationState || needsConversationState.size === 0);

  const mergeCandidate = (value: unknown, requireMatchingCompany: boolean) => {
    if (!value || typeof value !== "object") return;
    const row = value as CandidateIssueShape;
    const rowCompanyId = typeof row.companyId === "string" ? row.companyId : null;
    if (requireMatchingCompany ? rowCompanyId !== companyId : (rowCompanyId !== null && rowCompanyId !== companyId)) {
      return;
    }
    const rawId = row.id;
    if (typeof rawId !== "string") return;
    const id = rawId.trim().toLowerCase();
    if (!wanted.has(id)) return;

    const existing = found.get(id);
    const title = typeof row.title === "string" ? row.title : existing?.title;
    if (title === undefined) return;

    const rawStatus = row.status;
    const rawConversationState = row.externalConversationState;
    const rawOriginKind = row.originKind;
    const rawOriginId = row.originId;
    const hasConversationState = isConversationState(rawConversationState);
    const hasOriginKind = isIssueOriginKind(rawOriginKind);
    const hasOriginId = typeof rawOriginId === "string" || rawOriginId === null;

    found.set(id, {
      id,
      companyId,
      identifier: (typeof row.identifier === "string" ? row.identifier : null) ?? existing?.identifier ?? null,
      title,
      status: isIssueStatus(rawStatus) ? rawStatus : (existing?.status ?? "backlog"),
      externalConversationState: hasConversationState
        ? rawConversationState
        : existing?.externalConversationState,
      originKind: hasOriginKind ? rawOriginKind : existing?.originKind,
      originId: hasOriginId ? rawOriginId : existing?.originId,
    });

    if (hasConversationState) needsConversationState?.delete(id);
    if (hasOriginKind || hasOriginId) needsOrigin?.delete(id);
  };

  for (const id of wanted) {
    mergeCandidate(queryClient.getQueryData<unknown>(queryKeys.issues.detail(id)), true);
    mergeCandidate(queryClient.getQueryData<unknown>([...queryKeys.issues.detail(id), "core"]), true);
  }
  if (isComplete()) return found;

  // Also check identifier-keyed detail or core entries when direct UUID keys missed.
  for (const [key, cached] of queryClient.getQueriesData<unknown>({ queryKey: ISSUE_DETAIL_PREFIX })) {
    if (Array.isArray(key) && typeof key[2] === "string" && wanted.has(key[2].trim().toLowerCase())) {
      continue;
    }
    mergeCandidate(cached, true);
    if (isComplete()) return found;
  }

  for (const [, cached] of queryClient.getQueriesData<unknown>({ queryKey: queryKeys.issues.summaries(companyId) })) {
    if (!Array.isArray(cached)) continue;
    for (const entry of cached) {
      mergeCandidate(entry, false);
      if (isComplete()) return found;
    }
  }

  if (!includeOrigin && found.size === wanted.size) return found;

  for (const [key, cached] of queryClient.getQueriesData<unknown>({ queryKey: queryKeys.issues.list(companyId) })) {
    if (Array.isArray(key) && typeof key[2] === "string" && excludedSubkeys.has(key[2])) {
      continue;
    }
    for (const rows of extractCollections(cached)) {
      for (const entry of rows) {
        mergeCandidate(entry, false);
        if (includeOrigin ? isComplete() : found.size === wanted.size) {
          return found;
        }
      }
    }
  }

  return found;
}
