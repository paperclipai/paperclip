import { useEffect, useLayoutEffect } from "react";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useSidebar } from "@/context/SidebarContext";
import { sessionsLocationState, useSessions } from "@/hooks/useSessions";
import { useLocation, useNavigate, useParams } from "@/lib/router";
import { readIssueDetailBreadcrumb } from "@/lib/issueDetailBreadcrumb";
import { TaskDetailSurface } from "./IssueDetail";
import { SessionPanes } from "@/components/sessions/SessionPanes";
import {
  SessionsBoard,
  SessionsList,
  SessionsListHeader,
  SessionsNav,
  SessionsPickUp,
} from "@/components/sessions/SessionsBrowser";

/**
 * Sessions: work threads with agents, Craft-style. On desktop the Layout puts
 * the filters and list beside this page (SessionsSidebar), and this page is
 * the reading pane, so the task thread keeps `#main-content` as its scroller.
 * The board view uses the whole pane. On mobile this page shows the list, or
 * the selected session.
 */
export function Sessions() {
  const { issueId } = useParams<{ issueId?: string }>();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { isMobile } = useSidebar();
  const state = useSessions();
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    if (!issueId) setBreadcrumbs([{ label: "Sessions" }]);
  }, [issueId, setBreadcrumbs]);
  // The task thread names where it was opened from; a session opened by a
  // link or reload still belongs to Sessions, not Tasks.
  const missingSource = !readIssueDetailBreadcrumb(null, location.state, location.search);
  useLayoutEffect(() => {
    if (missingSource) navigate({ pathname: location.pathname, search: location.search, hash: location.hash }, { replace: true, state: sessionsLocationState(state.url.search) });
  }, [missingSource, navigate, location.pathname, location.search, location.hash, state.url.search]);

  if (isMobile && issueId) return <TaskDetailSurface key={issueId} />;
  if (state.url.view === "board" && !issueId) {
    return (
      <div className="-mx-4 flex h-full min-h-0 flex-col md:-mx-6">
        <SessionsListHeader state={state} />
        <SessionsBoard state={state} />
      </div>
    );
  }
  if (isMobile) {
    return (
      <div className="-mx-4 flex flex-col">
        <SessionsListHeader state={state} />
        <SessionsList state={state} />
        <details className="mx-4 mt-2 rounded-lg border border-border">
          <summary className="cursor-pointer px-3 py-2 text-(length:--text-compact) font-medium">Filters</summary>
          <SessionsNav state={state} />
        </details>
      </div>
    );
  }
  return <SessionPanes routeRef={issueId ?? null} state={state} emptyState={<SessionsPickUp state={state} />} />;
}
