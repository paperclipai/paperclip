import { useLayoutEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { Agent, Issue, IssueLabel } from "@paperclipai/shared";
import { Layout } from "@/components/Layout";
import { usePanel } from "@/context/PanelContext";
import { PluginLauncherProvider } from "@/plugins/launchers";
import { Route, Routes, useLocation, useNavigate } from "@/lib/router";
import type { IssueChatComment } from "@/lib/issue-chat-messages";
import { getRecentTasksStorageKey } from "@/lib/recent-tasks";
import { sessionPanesStore } from "@/lib/session-panes";
import { Sessions } from "@/pages/Sessions";
import { IssueDetail } from "@/pages/IssueDetail";
import { AgentChats } from "@/pages/AgentChats";
import { storybookAgents, storybookIssues } from "../../fixtures/paperclipData";

export type SessionsScenario = "list" | "board" | "empty" | "selected" | "panes";

const COMPANY_ID = storybookIssues[0]!.companyId;
const USER_ID = "user-board";

function makeAgent(id: string, name: string, icon: string, title: string): Agent {
  return { ...storybookAgents[0]!, id, urlKey: id, name, icon, title, status: "idle" } as Agent;
}

const agents: Agent[] = [
  makeAgent("agent-cos", "Chief of Staff", "sparkles", "Chief of Staff"),
  makeAgent("agent-product", "Product Lead", "compass", "Product Lead"),
  { ...storybookAgents[0]!, status: "idle" },
];

const labels: IssueLabel[] = [
  { id: "label-escrow", companyId: COMPANY_ID, name: "Escrow offices", color: "#8b5cf6", createdAt: new Date(), updatedAt: new Date() },
  { id: "label-growth", companyId: COMPANY_ID, name: "Growth", color: "#10b981", createdAt: new Date(), updatedAt: new Date() },
];

const HOUR = 3_600_000;

function sessionIssue(n: number, title: string, status: Issue["status"], agentId: string, hoursAgo: number, labelIds: string[] = []): Issue {
  const at = new Date(Date.now() - hoursAgo * HOUR);
  return {
    ...storybookIssues[0]!,
    id: `00000000-0000-4000-8000-${String(900 + n).padStart(12, "0")}`,
    identifier: `PAP-${900 + n}`,
    title,
    description: "",
    status,
    displayStatus: undefined,
    assigneeAgentId: agentId,
    assigneeUserId: null,
    conversationAgentId: null,
    parentId: null,
    executionRunId: null,
    checkoutRunId: null,
    executionLockedAt: null,
    blockedBy: [],
    blocks: [],
    labelIds,
    labels: labels.filter((label) => labelIds.includes(label.id)),
    hiddenAt: null,
    currentExecutionWorkspace: null,
    isUnreadForMe: n === 2,
    lastActivityAt: at,
    updatedAt: at,
    createdAt: new Date(at.getTime() - HOUR),
  } as Issue;
}

const sessions: Issue[] = [
  sessionIssue(1, "Draft the escrow office pricing one-pager", "in_progress", "agent-cos", 0.02, ["label-escrow"]),
  sessionIssue(2, "Review onboarding for the Pixel texting flow", "in_review", "agent-product", 1.5),
  sessionIssue(3, "Chase the three pilot offices for signed terms", "todo", "agent-cos", 3, ["label-escrow", "label-growth"]),
  sessionIssue(4, "Plan the December 9 revenue push", "todo", "agent-cos", 30, ["label-growth"]),
  sessionIssue(5, "Fix the wire-instruction verification copy", "blocked", "agent-codex", 50),
  sessionIssue(6, "Summarize last week's office feedback", "done", "agent-product", 52),
  sessionIssue(7, "Investigate flaky invoice export test", "backlog", "agent-codex", 54),
  sessionIssue(8, "Retire the seat-pricing experiment", "cancelled", "agent-product", 76),
];
const archived: Issue[] = [sessionIssue(9, "Old pricing survey", "done", "agent-cos", 300)];

function comment(id: string, issueId: string, body: string, agentId: string | null, minutesAgo: number): IssueChatComment {
  const createdAt = new Date(Date.now() - minutesAgo * 60_000);
  return {
    id, companyId: COMPANY_ID, issueId, body,
    authorType: agentId ? "agent" : "user",
    authorAgentId: agentId,
    authorUserId: agentId ? null : USER_ID,
    runId: null, createdAt, updatedAt: createdAt, presentation: null, metadata: null,
  };
}

const threads = new Map<string, IssueChatComment[]>([
  [sessions[0]!.id, [
    comment("c1", sessions[0]!.id, "Can you draft a one-pager for escrow offices? $10 per transaction, invoiced to the office, which can pass it through to the buyer.", null, 6),
    comment("c2", sessions[0]!.id, "Drafted. The page leads with what the office saves on wire-fraud checks, then the price: **$10 per transaction**, invoiced monthly, with a line the office can pass through on the settlement statement.\n\nTwo open questions before I send it to you for review:\n\n1. Do we name the pilot offices as references?\n2. Should the minimum be 50 transactions a month, or none?", "agent-cos", 2),
  ]],
  [sessions[1]!.id, [
    comment("c3", sessions[1]!.id, "Walk through the Pixel texting onboarding and tell me where an escrow officer would get stuck.", null, 95),
    comment("c4", sessions[1]!.id, "Two places. The verification text arrives before the officer has named the transaction, so it reads like spam. And the reply keyword is case-sensitive.\n\nI moved both into the review doc. Ready for you to look at.", "agent-product", 90),
  ]],
]);

export interface SessionsPrototypeProps {
  scenario?: SessionsScenario;
}

/** Production Layout and Sessions page against an in-memory API. */
export function SessionsPrototype({ scenario = "list" }: SessionsPrototypeProps) {
  const [ready, setReady] = useState(false);
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const initialRouteSet = useRef(false);
  const queryClient = useQueryClient();
  const { setPanelVisible } = usePanel();
  useLayoutEffect(() => { setPanelVisible(false); }, [setPanelVisible]);
  useLayoutEffect(() => {
    const originalFetch = window.fetch;
    const rows = scenario === "empty" ? [] : sessions.map((issue) => ({ ...issue }));
    const archivedRows = scenario === "empty" ? [] : archived;
    const recentTasksKey = getRecentTasksStorageKey(COMPANY_ID, USER_ID);
    const previousRecentTasks = localStorage.getItem(recentTasksKey);
    localStorage.setItem(recentTasksKey, "[]");
    const pinKey = `paperclip.coordinator.pinned-nav.v1:${USER_ID}`;
    const previousPins = localStorage.getItem(pinKey);
    localStorage.setItem(pinKey, JSON.stringify(scenario === "empty" ? [] : [`task:${COMPANY_ID}:${sessions[2]!.id}`]));
    const find = (ref: string | undefined) => [...rows, ...archivedRows].find((issue) => issue.id === ref || issue.identifier === ref);
    window.fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, window.location.origin);
      const path = url.pathname;
      if (!path.startsWith("/api/")) return originalFetch(input, init);
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : {};
      if (path === "/api/workspace-preferences/me")
        return Response.json({ userId: USER_ID, coordinatorWorkspaceEnabled: true, updatedAt: null });
      if (path === "/api/instance/settings/experimental")
        return Response.json({ enableAgentChat: true, enableStreamlinedUi: true, enableClassicTaskInterface: false, enableExperimentalFileViewer: true });
      if (path === "/api/instance/settings") return Response.json({ experimental: {} });
      if (path === "/api/instance/settings/general") return Response.json({});
      if (path === "/api/cli-auth/me")
        return Response.json({ source: "local_implicit", isInstanceAdmin: true, companyIds: [COMPANY_ID], memberships: [] });
      if (/\/companies\/[^/]+\/labels$/.test(path)) return Response.json(labels);
      if (/\/companies\/[^/]+\/agents$/.test(path)) return Response.json(agents);
      if (/\/companies\/[^/]+\/chats$/.test(path)) return Response.json([]);
      if (/\/companies\/[^/]+\/issues$/.test(path)) {
        if (url.searchParams.get("touchedByUserId") === "me")
          return Response.json(url.searchParams.get("inboxArchive") === "archived" ? archivedRows : rows);
        return Response.json([]);
      }
      const taskRef = path.match(/\/issues\/([^/]+)/)?.[1];
      const task = find(taskRef);
      if (method === "PATCH" && task && /\/issues\/[^/]+$/.test(path)) {
        Object.assign(task, body);
        return Response.json(task);
      }
      if (method === "POST" && task && path.endsWith("/comments")) {
        const row = { ...comment(crypto.randomUUID(), task.id, body.body, null, 0), clientRequestId: body.clientRequestId };
        threads.set(task.id, [...(threads.get(task.id) ?? []), row]);
        return Response.json(row);
      }
      if (method === "POST" && path.endsWith("/read")) return Response.json({});
      if (method !== "GET") return Response.json({ error: "This operation is not configured in the Storybook fixture." }, { status: 422 });
      if (path.endsWith("/resource-memberships/me"))
        return Response.json({ projectMemberships: {}, agentMemberships: {}, starredProjectIds: [], starredAgentIds: [], starredDocumentIds: [], projectStarredAt: {}, agentStarredAt: {}, documentStarredAt: {}, updatedAt: null });
      if (task) {
        const history = threads.get(task.id) ?? [];
        if (/\/issues\/[^/]+\/(decision-receipts|chat-handoffs)$/.test(path)) return Response.json({ items: [], nextCursor: null });
        if (path.endsWith("/recent-comments"))
          return Response.json({ comments: history, latestCommentId: history.at(-1)?.id ?? null, oldestCommentId: history[0]?.id ?? null, hasMore: false });
        if (path.endsWith("/comments")) return Response.json([...history].reverse());
        if (path.endsWith("/queued-comments")) return Response.json({ issueId: task.id, queueId: null, entries: [], revision: "empty" });
        if (path.endsWith("/tree-control/state")) return Response.json({ activePauseHold: null, activeHolds: [] });
        if (path.includes("active-run")) return Response.json(null);
        if (/\/documents\/[^/]+$/.test(path)) return Response.json({ error: "No document" }, { status: 404 });
        if (/\/issues\/[^/]+$/.test(path)) return Response.json(task);
        return Response.json([]);
      }
      if (/\/companies\/[^/]+\/email\/tasks\/[^/]+$/.test(path)) return Response.json(null);
      if (/\/agents\/[^/]+$/.test(path))
        return Response.json(agents.find((agent) => path.endsWith(agent.id) || path.endsWith(agent.urlKey ?? "")) ?? agents[0]);
      if (/^\/api\/adapters\/[^/]+\/config-schema$/.test(path)) return Response.json({ error: "No schema override" }, { status: 404 });
      if (
        path === "/api/companies" || path === "/api/auth/get-session" || path === "/api/adapters" || path === "/api/health"
        || /\/companies\/[^/]+\/(projects|dashboard|sidebar-badges|user-directory|approvals)$/.test(path)
        || /^\/api\/companies\/[^/]+\/(adapters\/|environments)/.test(path)
      ) return originalFetch(input, init);
      return Response.json([]);
    };
    queryClient.clear();
    sessionPanesStore.reset();
    if (scenario === "panes") {
      sessionPanesStore.update(() => ({
        panes: [
          { id: "story-pane-1", ref: sessions[0]!.identifier, fresh: false },
          { id: "story-pane-2", ref: sessions[1]!.identifier, fresh: false },
          { id: "story-pane-3", ref: null, fresh: true },
        ],
        focusedId: "story-pane-3",
      }));
    }
    setReady(true);
    return () => {
      window.fetch = originalFetch;
      if (previousRecentTasks === null) localStorage.removeItem(recentTasksKey);
      else localStorage.setItem(recentTasksKey, previousRecentTasks);
      if (previousPins === null) localStorage.removeItem(pinKey);
      else localStorage.setItem(pinKey, previousPins);
      queryClient.clear();
      sessionPanesStore.reset();
    };
  }, [scenario, queryClient]);
  useLayoutEffect(() => {
    if (!ready || initialRouteSet.current) return;
    initialRouteSet.current = true;
    navigate(
      scenario === "selected" ? `/PAP/sessions/${sessions[0]!.identifier}`
        : scenario === "board" ? "/PAP/sessions?view=board"
          : "/PAP/sessions",
      { replace: true },
    );
  }, [ready, navigate, scenario]);
  if (!ready || pathname === "/PAP/storybook") return null;
  return (
    <PluginLauncherProvider>
      <Routes>
        <Route path="/:companyPrefix" element={<Layout />}>
          <Route path="sessions/:issueId?" element={<Sessions />} />
          <Route path="issues/:issueId" element={<IssueDetail />} />
          <Route path="chats" element={<AgentChats />} />
        </Route>
      </Routes>
    </PluginLauncherProvider>
  );
}
