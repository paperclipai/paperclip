import { useCallback, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { useAccountIdentity } from "@/api/companies-query";
import { agentsApi } from "@/api/agents";
import { authApi } from "@/api/auth";
import { issuesApi } from "@/api/issues";
import { useCompany } from "@/context/CompanyContext";
import { usePinnedNavigation } from "@/hooks/usePinnedNavigation";
import { createIssueDetailLocationState } from "@/lib/issueDetailBreadcrumb";
import { queryKeys } from "@/lib/queryKeys";
import { useLocation, useSearchParams } from "@/lib/router";
import {
  countSessions,
  filterSessions,
  isSessionIssue,
  parseSessionFilter,
  type SessionFilterId,
} from "@/lib/sessions";

/** How many recent sessions one view loads. Counts cover this window. */
export const SESSIONS_LIMIT = 200;

export type SessionsViewMode = "list" | "board";

export function sessionsQueryKey(companyId: string, archived: boolean, userId: string | null) {
  return [...queryKeys.issues.listTouchedByMe(companyId), "sessions", archived ? "archived" : "active", SESSIONS_LIMIT, userId] as const;
}

function fetchSessions(companyId: string, archived: boolean) {
  return issuesApi.list(companyId, {
    touchedByUserId: "me",
    includeReadState: true,
    ...(archived ? { inboxArchive: "archived" as const } : { inboxArchivedByUserId: "me" }),
    sortField: "updated",
    sortDir: "desc",
    limit: SESSIONS_LIMIT,
  }).then((rows) => rows.filter(isSessionIssue));
}

/** Filter, label, agent and view live in the URL so a reload or link keeps them. */
export function useSessionsUrlState() {
  const [params, setParams] = useSearchParams();
  const filter = parseSessionFilter(params.get("filter"));
  const labelId = params.get("label");
  const agentId = params.get("agent");
  const view: SessionsViewMode = params.get("view") === "board" ? "board" : "list";
  const update = useCallback((next: Partial<{ filter: SessionFilterId; labelId: string | null; agentId: string | null; view: SessionsViewMode }>) => {
    setParams((current) => {
      const out = new URLSearchParams(current);
      const set = (key: string, value: string | null | undefined, fallback?: string) => {
        if (value === undefined) return;
        if (value === null || value === fallback) out.delete(key);
        else out.set(key, value);
      };
      set("filter", next.filter, "all");
      set("label", next.labelId);
      set("agent", next.agentId);
      set("view", next.view, "list");
      return out;
    }, { replace: true });
  }, [setParams]);
  return { filter, labelId, agentId, view, update, search: params.toString() };
}

/** Search to carry onto a session link: filters stay, the board view does not. */
export function sessionLinkSearch(search: string) {
  const params = new URLSearchParams(search);
  params.delete("view");
  const value = params.toString();
  return value ? `?${value}` : "";
}

export function sessionPath(issue: Pick<Issue, "identifier" | "id">, search = "") {
  return `/sessions/${encodeURIComponent(issue.identifier ?? issue.id)}${sessionLinkSearch(search)}`;
}

/** Link state so the task thread's breadcrumb leads back to Sessions. */
export function sessionsLocationState(search = "") {
  return createIssueDetailLocationState("Sessions", `/sessions${sessionLinkSearch(search)}`, "issues");
}

/** Selected session ref, read from the path so the sidebar can see it outside the route element. */
export function useSelectedSessionRef() {
  const { pathname } = useLocation();
  const match = pathname.match(/\/sessions\/([^/?#]+)/);
  return match ? decodeURIComponent(match[1]!) : null;
}

export function useSessionRows({ includeArchived = true }: { includeArchived?: boolean } = {}) {
  const { selectedCompanyId: companyId } = useCompany();
  const session = useQuery({ queryKey: queryKeys.auth.session, queryFn: () => authApi.getSession() });
  const { current, userId } = useAccountIdentity();
  const active = useQuery({
    queryKey: sessionsQueryKey(companyId ?? "", false, userId),
    queryFn: () => fetchSessions(companyId!, false),
    enabled: !!companyId && current,
  });
  const archived = useQuery({
    queryKey: sessionsQueryKey(companyId ?? "", true, userId),
    queryFn: () => fetchSessions(companyId!, true),
    enabled: !!companyId && current && includeArchived,
  });
  return { companyId, userId, session, active, archived };
}

export function useSessions() {
  const { companyId, userId, session, active, archived } = useSessionRows();
  const url = useSessionsUrlState();
  const pins = usePinnedNavigation(userId);
  const agents = useQuery({
    queryKey: queryKeys.agents.list(companyId!),
    queryFn: () => agentsApi.list(companyId!),
    enabled: !!companyId,
  });
  const labels = useQuery({
    queryKey: queryKeys.issues.labels(companyId!),
    queryFn: () => issuesApi.listLabels(companyId!),
    enabled: !!companyId,
  });
  const activeRows = active.data ?? [];
  const archivedRows = archived.data ?? [];
  const counts = useMemo(() => ({ ...countSessions(activeRows, pins.keys), archived: archivedRows.length }), [activeRows, archivedRows.length, pins.keys]);
  const visible = useMemo(() => filterSessions(url.filter === "archived" ? archivedRows : activeRows, {
    filter: url.filter === "archived" ? "all" : url.filter,
    labelId: url.labelId,
    agentId: url.agentId,
  }, pins.keys), [activeRows, archivedRows, url.filter, url.labelId, url.agentId, pins.keys]);
  const labelCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const issue of activeRows) for (const id of issue.labelIds ?? issue.labels?.map((label) => label.id) ?? []) counts.set(id, (counts.get(id) ?? 0) + 1);
    return counts;
  }, [activeRows]);
  const listQuery = url.filter === "archived" ? archived : active;
  return {
    companyId,
    userId,
    url,
    pins,
    agents: agents.data ?? [],
    labels: labels.data ?? [],
    labelCounts,
    sessions: activeRows,
    visible,
    counts,
    loading: session.isPending || listQuery.isPending,
    error: listQuery.error ?? null,
    retry: () => { void listQuery.refetch(); },
  };
}
