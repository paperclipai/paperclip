// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Issue, MinichatPageContextPayload } from "@paperclipai/shared";
import { grokBotApi } from "../api/grokBot";
import { BreadcrumbBar } from "../components/BreadcrumbBar";
import { BreadcrumbProvider } from "../context/BreadcrumbContext";
import { PanelProvider } from "../context/PanelContext";
import { ThemeProvider } from "../context/ThemeContext";
import { ToastProvider } from "../context/ToastContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { DialogProvider } from "../context/DialogContext";
import { PropertiesPanel } from "../components/PropertiesPanel";
import { TaskDetailSurface } from "./IssueDetail";
import { recentIssueRunWindowQueryKey } from "../lib/issue-chat-history-queries";
import { queryKeys } from "../lib/queryKeys";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";
const AGENT: Agent = {
  id: "agent-cos",
  companyId: COMPANY_ID,
  name: "Chief of Staff",
  urlKey: "chief-of-staff",
  role: "ceo",
  title: "Chief of Staff",
  icon: null,
  status: "idle",
  reportsTo: null,
  capabilities: null,
  adapterType: "claude_local",
  adapterConfig: {},
  runtimeConfig: {},
  budgetMonthlyCents: 0,
  spentMonthlyCents: 0,
  pauseReason: null,
  pausedAt: null,
  permissions: { canCreateAgents: false },
  lastHeartbeatAt: null,
  metadata: null,
  createdAt: new Date("2026-08-01T10:00:00Z"),
  updatedAt: new Date("2026-08-01T10:00:00Z"),
};

const BASE_ISSUE: Issue = {
  id: "11111111-1111-4111-8111-111111111111",
  companyId: COMPANY_ID,
  projectId: null,
  projectWorkspaceId: null,
  goalId: null,
  parentId: null,
  title: "Streamlined mobile task detail test",
  description: "Verify mobile Properties sheet and More task actions menu.",
  status: "in_progress",
  priority: "medium",
  reviewPolicy: null,
  assigneeAgentId: AGENT.id,
  assigneeUserId: null,
  responsibleUserId: null,
  checkoutRunId: null,
  executionRunId: null,
  executionAgentNameKey: null,
  executionLockedAt: null,
  createdByAgentId: null,
  createdByUserId: "user-1",
  issueNumber: 6794,
  identifier: "PAP-6794",
  originKind: "manual",
  originId: null,
  originRunId: null,
  requestDepth: 0,
  billingCode: null,
  assigneeAdapterOverrides: null,
  executionPolicy: null,
  executionState: null,
  executionWorkspaceId: null,
  executionWorkspacePreference: null,
  executionWorkspaceSettings: null,
  startedAt: null,
  completedAt: null,
  cancelledAt: null,
  hiddenAt: null,
  project: null,
  goal: null,
  currentExecutionWorkspace: null,
  workProducts: [],
  mentionedProjects: [],
  myLastTouchAt: null,
  lastExternalCommentAt: null,
  lastActivityAt: null,
  isUnreadForMe: false,
  workMode: "standard",
  createdAt: new Date("2026-08-01T10:00:00Z"),
  updatedAt: new Date("2026-08-01T10:00:00Z"),
};

const CHAT_ISSUE: Issue = {
  ...BASE_ISSUE,
  id: "22222222-2222-4222-8222-222222222222",
  identifier: "PAP-9001",
  title: "Chat with Chief of Staff",
  conversationAgentId: AGENT.id,
};

const testState = vi.hoisted(() => ({
  issue: null as Issue | null,
  agent: null as Agent | null,
  coordinator: false,
  isMobile: false,
  userId: "user-1",
  comments: [] as Array<Record<string, unknown>>,
  liveRuns: [] as Array<Record<string, unknown>>,
  activeRun: null as Record<string, unknown> | null,
  runs: [] as Array<Record<string, unknown>>,
  cancelledRunIds: [] as string[],
  onCancel: null as ((id: string) => Response | undefined) | null,
  verifiedStopIds: [] as string[],
  stopVerification: null as Promise<void> | null,
  postCommentDelay: null as (() => Promise<void>) | null,
}));

vi.mock("../context/SidebarContext", () => ({
  useSidebar: () => ({
    isMobile: testState.isMobile,
    sidebarOpen: false,
    setSidebarOpen: vi.fn(),
    toggleSidebar: vi.fn(),
  }),
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: COMPANY_ID,
    selectedCompany: { id: COMPANY_ID, name: "Paperclip", issuePrefix: "PAP" },
    companies: [{ id: COMPANY_ID, name: "Paperclip", issuePrefix: "PAP" }],
    setSelectedCompanyId: vi.fn(),
  }),
  useOptionalCompany: () => ({
    selectedCompanyId: COMPANY_ID,
    selectedCompany: { id: COMPANY_ID, name: "Paperclip", issuePrefix: "PAP" },
    companies: [{ id: COMPANY_ID, name: "Paperclip", issuePrefix: "PAP" }],
  }),
}));

vi.mock("../context/LiveUpdatesProvider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../context/LiveUpdatesProvider")>();
  return {
    ...actual,
    useTaskRunLiveUpdates: () => ({
      subscribe: () => () => undefined,
    }),
    useTranscriptLiveStream: () => ({
      events: [],
      connected: false,
    }),
  };
});

vi.mock("../context/DesignSandboxContext", () => ({
  useDesignSandbox: () => false,
}));

vi.mock("../hooks/useStreamlinedUiEnabled", () => ({
  useStreamlinedUiEnabled: () => ({ enabled: true, loaded: true }),
}));

vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ enabled: testState.coordinator, loaded: true, userId: testState.userId }),
}));

const NO_SLOTS = vi.hoisted(() => ({ slots: [] as unknown[], launchers: [] as unknown[] }));

vi.mock("@/plugins/slots", () => ({
  usePluginSlots: () => NO_SLOTS,
  PluginSlotOutlet: () => null,
  PluginSlotMount: () => null,
}));

vi.mock("@/plugins/launchers", () => ({
  usePluginLaunchers: () => NO_SLOTS,
  PluginLauncherOutlet: () => null,
}));

vi.mock("../components/task-side-panel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../components/task-side-panel")>();
  return {
    ...actual,
    TaskSidePanel: (props: Parameters<typeof actual.TaskSidePanel>[0]) => testState.coordinator
      ? <actual.TaskSidePanel {...props} />
      : <div data-testid="task-side-panel-sentinel"><span>Side panel for {props.issue.identifier}</span></div>,
  };
});

vi.mock("../components/MarkdownEditor", async () => {
  const React = await import("react");
  const MarkdownEditor = React.forwardRef(function MockMarkdownEditor(
    props: { value?: string; onChange?: (value: string) => void; readOnly?: boolean },
    ref: React.ForwardedRef<{ focus: () => void }>,
  ) {
    const inputRef = React.useRef<HTMLTextAreaElement>(null);
    React.useImperativeHandle(ref, () => ({ focus: () => inputRef.current?.focus() }));
    return (
      <textarea
        ref={inputRef}
        data-testid="mock-markdown-editor"
        value={props.value ?? ""}
        readOnly={props.readOnly}
        onChange={(event) => props.onChange?.(event.target.value)}
      />
    );
  });
  return { MarkdownEditor };
});

vi.mock("@/lib/router", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  const { useTaskPanelPeek } = await import("../context/TaskPanelPeekContext");
  return {
    ...actual,
    Link: ({
      to,
      children,
      onClick,
      disableIssueQuicklook: _disableIssueQuicklook,
      issuePrefetch: _issuePrefetch,
      issueQuicklookSide: _issueQuicklookSide,
      issueQuicklookAlign: _issueQuicklookAlign,
      ...props
    }: {
      to: string;
      children: ReactNode;
      disableIssueQuicklook?: boolean;
      issuePrefetch?: unknown;
      issueQuicklookSide?: unknown;
      issueQuicklookAlign?: unknown;
    } & React.ComponentProps<"a">) => {
      const peek = useTaskPanelPeek();
      return (
        <a
          href={to}
          {...props}
          onClick={(event) => {
            onClick?.(event);
            const match = typeof to === "string" ? to.match(/\/issues\/([^/?#]+)/) : null;
            if (!event.defaultPrevented && match && peek?.opensOnClick) {
              event.preventDefault();
              peek.open({ taskRef: match[1]! });
            }
          }}
        >
          {children}
        </a>
      );
    },
  };
});

function nativeStop(runId: string, dispatchState: "pending" | "acknowledged") {
  return {
    id: runId, companyId: COMPANY_ID, agentId: AGENT.id, status: "cancelled", runtimeMode: "native",
    resultJson: { nativeCancellation: { schema: "paperclip.native-cancellation.v1", runId, companyId: COMPANY_ID, dispatchState } },
  };
}

function installMockFetch() {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const pathname = new URL(rawUrl, "http://localhost").pathname;
    const method = (init?.method ?? "GET").toUpperCase();
    const json = (data: unknown) =>
      new Response(JSON.stringify(data), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    if (method === "POST" && /^\/api\/issues\/[^/]+\/comments$/.test(pathname)) {
      const parsed = typeof init?.body === "string" ? JSON.parse(init.body) as { body?: string; clientRequestId?: string } : {};
      if (testState.postCommentDelay) await testState.postCommentDelay();
      return json({
        id: "33333333-3333-4333-8333-333333333333",
        companyId: COMPANY_ID,
        issueId: (testState.issue ?? BASE_ISSUE).id,
        authorType: "user",
        authorAgentId: null,
        authorUserId: "user-1",
        body: parsed.body ?? "",
        clientRequestId: parsed.clientRequestId ?? null,
        presentation: null,
        metadata: null,
        createdAt: "2026-12-04T15:00:00Z",
        updatedAt: "2026-12-04T15:00:00Z",
      });
    }
    if (method === "POST" && /^\/api\/heartbeat-runs\/([^/]+)\/cancel$/.test(pathname)) {
      const runId = pathname.split("/")[3]!;
      testState.cancelledRunIds.push(runId);
      const response = testState.onCancel?.(runId);
      if (response) return response;
      const cancelled = testState.liveRuns.find(run => run.id === runId);
      testState.liveRuns = testState.liveRuns.filter((run) => run.id !== runId);
      if (cancelled?.runtimeMode === "native") return json(nativeStop(runId, "pending"));
      return json({
        id: runId,
        companyId: COMPANY_ID,
        agentId: AGENT.id,
        status: "cancelled",
        runtimeMode: "legacy",
        resultJson: { executionCancellation: { state: "acknowledged" } },
      });
    }
    if (method === "GET" && /^\/api\/heartbeat-runs\/[^/]+$/.test(pathname)) {
      const runId = pathname.split("/")[3]!;
      if (testState.cancelledRunIds.includes(runId)) {
        testState.verifiedStopIds.push(runId);
        await testState.stopVerification;
        return json(nativeStop(runId, "acknowledged"));
      }
    }
    if (/^\/api\/issues\/[^/]+\/live-runs$/.test(pathname)) {
      return json(testState.liveRuns);
    }
    if (/^\/api\/issues\/[^/]+\/active-run$/.test(pathname)) return json(testState.activeRun);
    if (/^\/api\/issues\/[^/]+\/runs$/.test(pathname)) return json(testState.runs);

    if (pathname === "/api/auth/get-session") {
      return json({
        session: { id: `session-${testState.userId}`, userId: testState.userId },
        user: { id: testState.userId, email: `${testState.userId}@example.com`, name: "Riley Board", image: null },
      });
    }
    if (pathname === "/api/instance/settings/experimental") {
      return json({ enableStreamlinedUi: true, enableAgentChat: true });
    }
    if (pathname === "/api/workspace-preferences/me") {
      return json({ userId: "user-1", coordinatorWorkspaceEnabled: false, updatedAt: null });
    }
    if (pathname === "/api/cli-auth/me") {
      return json({ source: "local_implicit", isInstanceAdmin: true, companyIds: [COMPANY_ID], memberships: [] });
    }
    if (pathname === `/api/companies/${COMPANY_ID}/agents`) {
      return json([testState.agent ?? AGENT]);
    }
    if (pathname === `/api/companies/${COMPANY_ID}/access/user-directory`) {
      return json({ users: [{ principalId: "user-1", status: "active", user: { name: "Riley Board" } }] });
    }
    if (/^\/api\/issues\/[^/]+\/(chat-handoffs|decision-receipts)$/.test(pathname)) {
      return json({ items: [], nextCursor: null });
    }
    if (/^\/api\/issues\/[^/]+$/.test(pathname)) {
      return json(testState.issue ?? BASE_ISSUE);
    }
    if (pathname === `/api/issues/${BASE_ISSUE.id}/inbox-archive`) {
      return json({ id: BASE_ISSUE.id, archivedAt: "2026-08-01T11:00:00Z" });
    }
    if (/^\/api\/issues\/[^/]+\/recent-comments$/.test(pathname)) {
      return json({
        comments: testState.comments,
        hasMore: false,
        latestCommentId: (testState.comments[testState.comments.length - 1]?.id as string | undefined) ?? null,
      });
    }
    if (/^\/api\/issues\/[^/]+\/queued-comments$/.test(pathname)) {
      return json({ queues: [], items: [], revision: "rev-1" });
    }
    if (/^\/api\/issues\/[^/]+\/tree-control\/state$/.test(pathname)) {
      return json({ activePauseHold: null });
    }
    if (/^\/api\/issues\/[^/]+\/documents\/plan$/.test(pathname)) {
      return new Response(JSON.stringify({ error: "Not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (/^\/api\/issues\/[^/]+\/runner-goal$/.test(pathname)) {
      return json(null);
    }
    if (/^\/api\/companies\/[^/]+\/email\/tasks\/[^/]+$/.test(pathname)) {
      return json(null);
    }
    return json([]);
  }) as typeof fetch;

  return () => {
    globalThis.fetch = originalFetch;
  };
}

describe("AgentChat desktop side panel toggle", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;
  let restoreFetch: () => void;

  beforeAll(async () => {
    await Promise.all([
      import("../components/task-side-panel"),
      import("@/components/chat/AgentWorkPanels"),
    ]);
  });

  beforeEach(() => {
    testState.issue = BASE_ISSUE;
    testState.agent = null;
    testState.coordinator = false;
    testState.isMobile = false;
    testState.userId = "user-1";
    testState.comments = [];
    testState.liveRuns = [];
    testState.activeRun = null;
    testState.runs = [];
    testState.cancelledRunIds = [];
    testState.onCancel = null;
    testState.verifiedStopIds = [];
    testState.stopVerification = null;
    testState.postCommentDelay = null;
    localStorage.clear();
    restoreFetch = installMockFetch();
    if (!globalThis.ResizeObserver) {
      globalThis.ResizeObserver = class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    restoreFetch();
  });

  async function flush() {
    for (let i = 0; i < 6; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
  }

  function Harness({ children, initialEntry }: { children: ReactNode; initialEntry: string }) {
    return (
      <QueryClientProvider client={client}>
        <ThemeProvider>
          <ToastProvider>
            <DialogProvider>
              <PanelProvider>
                <BreadcrumbProvider>
                  <MemoryRouter initialEntries={[initialEntry]}>
                    <TooltipProvider>{children}</TooltipProvider>
                  </MemoryRouter>
                </BreadcrumbProvider>
              </PanelProvider>
            </DialogProvider>
          </ToastProvider>
        </ThemeProvider>
      </QueryClientProvider>
    );
  }

  function panelText() {
    return container.querySelector("aside")?.textContent ?? "";
  }

  async function renderChat(
    issue: Issue | null,
    options?: {
      agent?: Agent;
      userId?: string | null;
      reload?: boolean;
      projectId?: string | null;
      pageContext?: MinichatPageContextPayload | null;
      initialEntry?: string;
    },
  ) {
    const targetAgent = options?.agent ?? AGENT;
    const targetUserId = options?.userId ?? testState.userId;
    if (options?.reload) {
      await act(async () => root.unmount());
      client.clear();
      client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      root = createRoot(container);
    }
    await act(async () => {
      root.render(
        <Harness initialEntry={options?.initialEntry ?? `/PAP/chats/${targetAgent.urlKey}`}>
          <BreadcrumbBar showPropertiesToggle />
          <TaskDetailSurface
            key={`${targetAgent.id}:${targetUserId ?? ""}`}
            conversation={{
              agent: targetAgent,
              issue,
              userId: targetUserId,
              ensureIssue: async () => issue ?? CHAT_ISSUE,
              ...(options?.projectId !== undefined ? { projectId: options.projectId } : {}),
              ...(options?.pageContext !== undefined ? { pageContext: options.pageContext } : {}),
            }}
          />
          <PropertiesPanel taskDetailLayout />
        </Harness>,
      );
    });
    await flush();
  }

  async function clickToggle() {
    const toggle = container.querySelector<HTMLButtonElement>('button[aria-label="Show properties"], button[aria-label="Hide properties"]');
    expect(toggle).not.toBeNull();
    await act(async () => toggle!.click());
    await flush();
  }

  it.each(["grok_bot", "codex"] as const)("shows desktop approval guidance in the active task footer for %s only", async (provider) => {
    const agent: Agent = { ...AGENT, adapterType: "paperclip_runner", adapterConfig: { provider } };
    testState.agent = agent;
    testState.liveRuns = [{
      id: "run-upload", status: "running", runtimeMode: "native", invocationSource: "assignment", triggerDetail: null,
      startedAt: "2026-12-04T15:00:00Z", finishedAt: null, createdAt: "2026-12-04T15:00:00Z",
      agentId: agent.id, agentName: agent.name, adapterType: agent.adapterType,
    }];
    await act(async () => {
      root.render(
        <Harness initialEntry={`/PAP/issues/${BASE_ISSUE.identifier}`}>
          <Routes><Route path="/:companyPrefix/issues/:issueId" element={<TaskDetailSurface />} /></Routes>
        </Harness>,
      );
    });
    await flush();
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="task-chat-live-transcript"]')).not.toBeNull();
    });
    const guidance = "If work stalls, check the Grok Bot desktop app for pending approvals, especially during file uploads.";
    if (provider === "grok_bot") {
      expect(container.textContent).toContain(guidance);
      expect(container.textContent).toContain("Usage not reported");
      expect(container.textContent).toContain("remote execution may continue");
    } else {
      expect(container.textContent).not.toContain(guidance);
    }
  });

  it.each(["muse", "openai_dot", "claude_duet"])("offers a fresh Stop during %s retry backoff after a late Stop", async (provider) => {
    const agent: Agent = { ...AGENT, adapterType: "paperclip_runner", adapterConfig: { provider } };
    testState.agent = agent;
    const createdAt = new Date().toISOString();
    const first = { id: "preparing", status: "running", runtimeMode: "legacy", startedAt: createdAt, createdAt,
      agentId: agent.id, agentName: agent.name, adapterType: agent.adapterType };
    const retry = { runId: "retry", status: "scheduled_retry" as const, retryOfRunId: first.id, agentId: agent.id,
      agentName: agent.name, scheduledRetryReason: "transient_failure", scheduledRetryAttempt: 1,
      scheduledRetryAt: new Date(Date.now() + 30_000).toISOString() };
    const stop = () => container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]');
    testState.liveRuns = [first];
    testState.issue = { ...CHAT_ISSUE, executionRunId: first.id };
    testState.onCancel = id => {
      if (id === first.id) {
        testState.issue = { ...CHAT_ISSUE, executionRunId: retry.runId, scheduledRetry: retry };
        testState.liveRuns = [];
        testState.runs = [
          { ...retry, createdAt, startedAt: null, runtimeMode: "legacy", adapterType: agent.adapterType,
            execution: { phase: "retry_scheduled", label: "Retry scheduled", canStop: true } },
          { ...first, runId: first.id, status: "failed", finishedAt: createdAt, errorCode: "plugin_worker_unavailable" },
        ];
        return Response.json({ error: "This attempt ended before Stop arrived.", code: "chat_retry_stop_target_changed",
          details: { runId: id, retryRunId: retry.runId } }, { status: 409 });
      }
      testState.runs[0] = { ...testState.runs[0], status: "cancelled", finishedAt: createdAt, execution: null };
      testState.issue = { ...CHAT_ISSUE, executionRunId: null, scheduledRetry: null, interruption: {
        intentId: null, observedRunId: id, observedRunStatus: "cancelled", sourceRunIds: [id], responsibility: "system",
        state: "resolved", retryStoppedBeforeStart: true, nextRetryAt: null, canRetry: false, userAction: null,
      } };
      return undefined;
    };
    await renderChat(testState.issue, { agent });
    await vi.waitFor(() => expect(stop()).not.toBeNull());
    await act(async () => stop()!.click());
    await flush();
    await vi.waitFor(() => expect(container.textContent).toContain("This attempt ended before Stop arrived."));
    expect(testState.cancelledRunIds).toEqual([first.id]);
    await vi.waitFor(() => expect(stop()).not.toBeNull());
    if (provider === "openai_dot") await renderChat(testState.issue, { agent, reload: true });
    await vi.waitFor(() => expect(stop()).not.toBeNull());
    if (provider === "claude_duet") {
      testState.onCancel!(retry.runId);
      await act(async () => { await client.invalidateQueries(); });
    } else {
      await act(async () => stop()!.click());
    }
    await flush();
    expect(testState.cancelledRunIds).toEqual(provider === "claude_duet" ? [first.id] : [first.id, retry.runId]);
    await vi.waitFor(() => expect(stop()).toBeNull());
    await vi.waitFor(() => expect(container.textContent).toContain("Retry stopped before it started."));
    await vi.waitFor(() => expect(container.textContent).not.toContain("This attempt ended before Stop arrived."));
    await vi.waitFor(() => expect(container.textContent).not.toContain("Resumes in"));
    expect(container.querySelector('[data-testid="task-execution-retry"]')).toBeNull();
  });

  it("targets the unstarted Grok retry from task chat through Grok Stop", async ({ onTestFinished }) => {
    const agent: Agent = { ...AGENT, adapterType: "paperclip_runner", adapterConfig: { provider: "grok_bot" } };
    testState.agent = agent;
    const runId = "scheduled-grok";
    const stopGrok = vi.spyOn(grokBotApi, "stop").mockImplementation(async () => {
      testState.runs[0] = { ...testState.runs[0], status: "cancelled", finishedAt: new Date().toISOString(), execution: null };
      testState.issue = { ...BASE_ISSUE, executionRunId: null, scheduledRetry: null, interruption: {
        intentId: null, observedRunId: runId, observedRunStatus: "cancelled", sourceRunIds: [runId], responsibility: "system",
        state: "resolved", retryStoppedBeforeStart: true, nextRetryAt: null, canRetry: false, userAction: null,
      } };
      return { stopped: true, remoteTerminationConfirmed: false };
    });
    onTestFinished(() => stopGrok.mockRestore());
    testState.issue = { ...BASE_ISSUE, executionRunId: runId, interruption: {
      intentId: null, observedRunId: runId, observedRunStatus: "scheduled_retry", sourceRunIds: [runId], responsibility: "system",
      state: "retry_scheduled", nextRetryAt: new Date(Date.now() + 60_000).toISOString(), canRetry: false, userAction: null,
    } };
    testState.runs = [{ runId, status: "scheduled_retry", agentId: agent.id, adapterType: agent.adapterType, startedAt: null,
      createdAt: new Date().toISOString(), scheduledRetryReason: "transient_failure", retryOfRunId: "failed-grok",
      execution: { phase: "retry_scheduled", label: "Retry scheduled", canStop: true } }];
    await act(async () => root.render(
      <Harness initialEntry={`/PAP/issues/${BASE_ISSUE.identifier}`}>
        <Routes><Route path="/:companyPrefix/issues/:issueId" element={<TaskDetailSurface />} /></Routes>
      </Harness>,
    ));
    await flush();
    const stop = () => container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]');
    await vi.waitFor(() => expect(stop()).not.toBeNull());
    await vi.waitFor(() => expect(container.textContent).toContain("Trying again in"));
    await vi.waitFor(() => expect(client.isFetching()).toBe(0));
    const invalidate = vi.spyOn(client, "invalidateQueries");
    await act(async () => stop()!.click());
    await flush();
    expect(stopGrok).toHaveBeenCalledExactlyOnceWith(COMPANY_ID, agent.id, runId);
    expect(testState.cancelledRunIds).toEqual([]);
    for (const ref of [BASE_ISSUE.identifier!, BASE_ISSUE.id]) {
      for (const key of ["detail", "runs", "liveRuns", "activeRun"] as const) {
        expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.issues[key](ref) });
      }
    }
    await vi.waitFor(() => expect(container.textContent).toContain("Retry stopped before it started."));
    expect(container.textContent).not.toContain("Trying again in");
    expect(stop()).toBeNull();
  });

  function duetQueue() {
    const agent: Agent = { ...AGENT, adapterType: "paperclip_runner", adapterConfig: { provider: "claude_duet" } };
    testState.agent = agent;
    const queued = (position: number) => ({
      id: `duet-${position}-run`, status: "queued", runtimeMode: "native", invocationSource: "assignment",
      triggerDetail: null, startedAt: null, finishedAt: null, createdAt: `2026-12-04T15:00:0${position}Z`,
      agentId: agent.id, agentName: agent.name, adapterType: agent.adapterType,
      execution: {
        phase: "queued", manualPickup: "claude_duet", label: "Waiting for Claude Duet pickup", cause: "agent_at_capacity",
        agentQueue: { agentId: agent.id, agentName: agent.name, position, queuedCount: 2, runningCount: 1, maxConcurrentRuns: 1 },
        nextAction: `Collect Duet turn ${position}.`,
      },
    });
    return { agent, first: queued(1), second: queued(2) };
  }

  it("shows the active Duet warning over a stale queue until a fresh live read restores pickup", async () => {
    const { agent, first } = duetQueue();
    const offer = { ...first, status: "running", startedAt: first.createdAt, execution: {
      phase: "waiting_for_provider", manualPickup: "claude_duet", lastConfirmedActivityAt: first.createdAt,
      label: "Waiting for Claude Duet", nextAction: "Collect this assignment.",
    } };
    const lost = { ...offer, execution: { phase: "waiting_for_provider", cause: "duet_assignment_unavailable",
      lastConfirmedActivityAt: first.createdAt, label: "Claude Duet assignment unavailable", nextAction: "Wait for this run to end." } };
    testState.issue = { ...CHAT_ISSUE, executionRunId: null };
    testState.activeRun = lost;
    testState.liveRuns = [first];
    const copy = () => container.querySelector('button[aria-label="Copy pickup prompt"]');
    await renderChat(testState.issue, { agent });
    await vi.waitFor(() => expect(container.textContent).toContain(lost.execution.nextAction));
    expect(container.querySelector(`a[href$="/runs/${first.id}"]`)?.textContent).toContain("View run");
    expect(copy()).toBeNull();
    const active = client.getQueryState(queryKeys.issues.activeRun(CHAT_ISSUE.id));
    expect(active?.data).toMatchObject({ id: first.id, execution: { cause: "duet_assignment_unavailable" } });
    testState.liveRuns = [offer];
    await act(async () => {
      client.setQueryData(queryKeys.issues.liveRuns(CHAT_ISSUE.id), [offer], { updatedAt: active!.dataUpdatedAt + 1 });
    });
    await vi.waitFor(() => expect(copy()).not.toBeNull());
    expect(container.textContent).toContain(offer.execution.nextAction);
    expect(container.textContent).not.toContain(lost.execution.nextAction);
  });

  it("retires a stopped retry notice when fresh pickup arrives before issue detail", async () => {
    const { agent, first } = duetQueue();
    const stopped = "cancelled-retry";
    testState.issue = { ...CHAT_ISSUE, executionRunId: null, scheduledRetry: null, interruption: {
      intentId: null, observedRunId: stopped, observedRunStatus: "cancelled", sourceRunIds: [stopped], responsibility: "system",
      state: "resolved", retryStoppedBeforeStart: true, nextRetryAt: null, canRetry: false, userAction: null,
    } };
    testState.runs = [{ ...first, runId: stopped, status: "cancelled", execution: null, finishedAt: first.createdAt }];
    await renderChat(testState.issue, { agent });
    await vi.waitFor(() => expect(container.textContent).toContain("Retry stopped before it started."));
    testState.liveRuns = [first];
    await act(async () => {
      client.setQueryData(queryKeys.issues.liveRuns(CHAT_ISSUE.id), [first]);
    });
    await flush();
    await vi.waitFor(() => expect(container.textContent).toContain("Collect Duet turn 1."));
    expect(container.textContent).not.toContain("Retry stopped before it started.");
  });

  it.each([true, false])("stops the displayed Duet turn when a newer queued run appears first (execution lock %s)", async (hasLock) => {
    const { agent, first, second } = duetQueue();
    testState.issue = { ...CHAT_ISSUE, executionRunId: hasLock ? first.id : null };
    testState.liveRuns = [second, first];
    await renderChat(testState.issue, { agent });
    await vi.waitFor(() => expect(container.textContent).toContain("Collect Duet turn 1."));
    expect(container.textContent).toContain("Collect Duet turn 2.");
    const stop = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]');
    expect(stop).not.toBeNull();
    await act(async () => stop!.click());
    await flush();
    expect(testState.cancelledRunIds).toEqual([first.id]);
    expect(testState.verifiedStopIds).toContain(first.id);
    expect(container.textContent).not.toContain("Collect Duet turn 1.");
    expect(container.textContent).toContain("Collect Duet turn 2.");
  });

  it.each([
    ["queued", "both", "paperclip_runner"],
    ["running", "both", "paperclip_runner"],
    ["queued", "active", "paperclip_runner"],
    ["queued", "live", "paperclip_runner"],
    ["running", "live", ""],
  ])("shows a recorded Duet Stop on reload while the run is still %s (%s)", async (status, source, adapterType) => {
    const { agent, first, second } = duetQueue();
    testState.isMobile = source === "live";
    testState.issue = { ...CHAT_ISSUE, executionRunId: first.id };
    testState.activeRun = {
      ...first, status, adapterType, startedAt: status === "running" ? first.createdAt : null,
      execution: {
        phase: "finishing", label: "Stopping in Paperclip", canStop: false, cause: "duet_stopping",
        nextAction: "Paperclip is stopping this run. Check Claude Duet for work that may still be running.",
      },
    };
    testState.liveRuns = [source === "active" ? first : testState.activeRun];
    if (source === "live") testState.activeRun = first;
    await renderChat(testState.issue, { agent });
    await vi.waitFor(() => expect(container.textContent).toContain("Stopping in Paperclip"));
    expect(container.querySelector('button[aria-label="Copy pickup prompt"]')).toBeNull();
    expect(container.querySelector('[data-testid="task-chat-composer-stop"]')).toBeNull();
    expect(container.textContent).not.toContain("Working");
    expect(container.textContent?.match(/Stopping in Paperclip/g)).toHaveLength(1);
    const guidance = container.querySelector('[role="status"] a[href="https://claude.ai/duet"]');
    expect(guidance?.parentElement?.textContent).toContain("Check Claude Duet for work that may still be running.");
    if (source !== "live") return;
    testState.issue = { ...CHAT_ISSUE, executionRunId: second.id };
    testState.activeRun = second;
    testState.liveRuns = [second];
    await act(async () => {
      client.setQueryData(queryKeys.issues.liveRuns(CHAT_ISSUE.id), [second]);
      client.setQueryData(queryKeys.issues.activeRun(CHAT_ISSUE.id), second);
    });
    await renderChat(testState.issue, { agent });
    await vi.waitFor(() => expect(container.textContent).toContain("Collect Duet turn 2."));
    expect(container.querySelector('button[aria-label="Copy pickup prompt"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Check Claude Duet");
    expect(container.textContent).not.toContain("Stopping in Paperclip");
  });

  it("shows Runtime guidance for a recorded Muse Stop on reload", async () => {
    const agent: Agent = { ...AGENT, adapterType: "paperclip_runner", adapterConfig: { provider: "muse" } };
    testState.agent = agent;
    testState.issue = { ...CHAT_ISSUE, executionRunId: "muse-run" };
    testState.liveRuns = [{
      id: "muse-run", status: "running", runtimeMode: "native", invocationSource: "assignment", triggerDetail: null,
      startedAt: "2026-12-04T15:00:00Z", finishedAt: null, createdAt: "2026-12-04T15:00:00Z",
      agentId: agent.id, agentName: agent.name, adapterType: agent.adapterType,
      execution: { phase: "finishing", label: "Stopping in Paperclip", canStop: false, cause: "muse_stopping",
        nextAction: "Wait for the run to end. Check Runtime for any outstanding worker review." },
    }];
    await renderChat(testState.issue, { agent });
    await vi.waitFor(() => expect(container.textContent).toContain("Stopping in Paperclip"));
    expect(container.textContent?.match(/Stopping in Paperclip/g)).toHaveLength(1);
    const guidance = container.querySelector('[role="status"] a[href$="/agents/chief-of-staff/runtime"]');
    expect(guidance?.parentElement?.textContent).toContain("Check Runtime for any outstanding worker review.");
    expect(container.querySelector('[data-testid="task-chat-composer-stop"]')).toBeNull();
    expect(container.querySelector('a[href="https://muse.ai"]')).toBeNull();
  });

  it("hides only the stopping Duet pickup and its open preview during native stop verification", async ({ onTestFinished }) => {
    const { agent, first, second } = duetQueue();
    testState.issue = CHAT_ISSUE;
    testState.liveRuns = [second, first];
    testState.activeRun = first;
    let confirm!: () => void;
    testState.stopVerification = new Promise<void>(resolve => { confirm = resolve; });
    onTestFinished(() => confirm());
    const write = vi.spyOn(await import("../lib/clipboard"), "copyTextToClipboard").mockResolvedValue(undefined);
    onTestFinished(() => write.mockRestore());
    await renderChat(testState.issue, { agent });
    const copy = () => container.querySelectorAll<HTMLButtonElement>('button[aria-label="Copy pickup prompt"]');
    await vi.waitFor(() => expect(copy()).toHaveLength(2));
    await act(async () => copy()[0]!.click());
    expect(document.body.textContent).toContain(`Only work on run ${first.id}`);
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]')!.click());
    await flush();
    expect(testState.verifiedStopIds).toContain(first.id);
    expect(copy()).toHaveLength(1);
    expect(document.body.textContent).not.toContain(`Only work on run ${first.id}`);
    expect(container.textContent).toContain("Collect Duet turn 2.");
    // Both live projections can lag behind the confirmed cancellation.
    testState.liveRuns = [second, first];
    await act(async () => confirm());
    await flush();
    expect(copy()).toHaveLength(1);
    expect(container.textContent).not.toContain("Collect Duet turn 1.");
    testState.activeRun = null;
    testState.liveRuns = [second];
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]')!.click());
    await flush();
    expect(testState.cancelledRunIds).toEqual([first.id, second.id]);
  });

  it("copies the same Duet run as Stop when the active run refreshes before the live list", async ({ onTestFinished }) => {
    const { agent, first, second } = duetQueue();
    const execution = { ...first.execution, cause: "manual_pickup", agentQueue: undefined, nextAction: null };
    testState.issue = { ...CHAT_ISSUE, executionRunId: second.id };
    testState.activeRun = { ...second, execution };
    testState.liveRuns = [{ ...first, execution }];
    const write = vi.spyOn(await import("../lib/clipboard"), "copyTextToClipboard").mockResolvedValue(undefined);
    onTestFinished(() => write.mockRestore());
    await renderChat(testState.issue, { agent });
    const copy = () => container.querySelectorAll<HTMLButtonElement>('button[aria-label="Copy pickup prompt"]');
    await vi.waitFor(() => expect(copy()).toHaveLength(2));
    await act(async () => copy()[0]!.click());
    testState.liveRuns = [testState.activeRun];
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]')!.click());
    await flush();
    expect(testState.cancelledRunIds).toEqual([second.id]);
    expect(write).toHaveBeenCalledWith(expect.stringContaining(`Only work on run ${second.id}`));
  });

  it("keeps the front Duet turn ahead of an unranked task-access warning", async () => {
    const { agent, first, second } = duetQueue();
    testState.issue = CHAT_ISSUE;
    testState.liveRuns = [{
      ...second,
      execution: { phase: "queued", cause: "duet_task_access", nextAction: "Check Duet task access." },
    }, first];
    await renderChat(testState.issue, { agent });
    await vi.waitFor(() => expect(container.textContent).toContain("Check Duet task access."));
    const text = container.textContent ?? "";
    expect(text).toContain("Collect Duet turn 1.");
    expect(text.match(/Copy pickup prompt/g)).toHaveLength(1);
    const stop = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]');
    expect(stop).not.toBeNull();
    await act(async () => stop!.click());
    await flush();
    expect(testState.cancelledRunIds).toEqual([first.id]);
    expect(text.indexOf("Collect Duet turn 1.")).toBeLessThan(text.indexOf("Check Duet task access."));
    expect(container.textContent).toContain("Check Duet task access.");
  });

  it.each([false, true])("drops a cancelled Duet pickup when active-run lags behind saved history (stale live list %s)", async (staleLiveList) => {
    const { agent, first, second } = duetQueue();
    testState.issue = CHAT_ISSUE;
    testState.activeRun = first;
    testState.liveRuns = staleLiveList ? [second, first] : [second];
    testState.runs = [{ ...first, ...nativeStop(first.id, "acknowledged"), runId: first.id, finishedAt: "2026-12-04T15:00:03Z", execution: null }];
    await renderChat(testState.issue, { agent });
    await vi.waitFor(() => expect(container.textContent).toContain("Collect Duet turn 2."));
    await vi.waitFor(() => expect(container.textContent).not.toContain("Collect Duet turn 1."));
    expect(container.textContent?.match(/Copy pickup prompt/g)).toHaveLength(1);
  });

  it("keeps a cancelled Duet pickup hidden when expanded task history misses the recent cancellation", async () => {
    const { first, second } = duetQueue();
    testState.activeRun = first;
    testState.liveRuns = [second, first];
    const cancelled = { ...first, ...nativeStop(first.id, "acknowledged"), runId: first.id, finishedAt: "2026-12-04T15:00:03Z", execution: null };
    for (const ref of [BASE_ISSUE.id, BASE_ISSUE.identifier!]) {
      client.setQueryData(["issues", "history-expanded", ref], true);
      client.setQueryData(recentIssueRunWindowQueryKey(ref), { runs: [], omittedRecentRuns: [cancelled], hasEarlierRuns: true });
      client.setQueryData(queryKeys.issues.runs(ref), []);
    }
    await act(async () => {
      root.render(
        <Harness initialEntry={`/PAP/issues/${BASE_ISSUE.identifier}`}>
          <Routes><Route path="/:companyPrefix/issues/:issueId" element={<TaskDetailSurface />} /></Routes>
        </Harness>,
      );
    });
    await flush();
    await vi.waitFor(() => expect(container.textContent).toContain("Collect Duet turn 2."));
    expect(container.textContent).not.toContain("Collect Duet turn 1.");
    expect(container.textContent?.match(/Copy pickup prompt/g)).toHaveLength(1);
  });

  it("opens the drawer for a saved chat and closes it again", async () => {
    localStorage.setItem("paperclip:panel-visible", "false");
    testState.issue = CHAT_ISSUE;
    await renderChat(CHAT_ISSUE);
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).toBe("true");
    await clickToggle();
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).not.toBe("true");
    await vi.waitFor(() => {
      expect(panelText()).toContain("Side panel for PAP-9001");
    });
    await clickToggle();
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("opens the drawer with the chat task list before the chat is saved", async () => {
    localStorage.setItem("paperclip:panel-visible", "false");
    await renderChat(null);
    expect(container.querySelector('button[aria-label="Show properties"]')).not.toBeNull();
    await clickToggle();
    const aside = container.querySelector("aside");
    expect(aside?.getAttribute("aria-hidden")).not.toBe("true");
    expect(panelText()).toContain("Tasks");
    expect(panelText()).toContain("This agent hasn't worked on any tasks yet.");
    await clickToggle();
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("opens a coordinator chat's drawer on the tasks from that conversation", async () => {
    testState.coordinator = true;
    testState.issue = CHAT_ISSUE;
    await renderChat(CHAT_ISSUE);
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).toBe("true");
    await clickToggle();
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).not.toBe("true");
    await vi.waitFor(() => {
      expect(container.querySelector('section[aria-label="Tasks from this conversation"]')).not.toBeNull();
      expect(panelText()).toContain("Tasks created from this conversation will appear here.");
    });
  });

  it("opens an unsaved coordinator chat's drawer on its empty task list", async () => {
    testState.coordinator = true;
    await renderChat(null);
    await clickToggle();
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).not.toBe("true");
    expect(panelText()).toContain("Tasks created from this conversation will appear here.");
  });

  const setEditorValue = async (value: string) => {
    await vi.waitFor(() => expect(container.querySelector('[data-testid="mock-markdown-editor"]')).not.toBeNull());
    const editor = container.querySelector<HTMLTextAreaElement>('[data-testid="mock-markdown-editor"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(editor, value);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  it("keeps separate chat rows while an identical second /new is being saved", async () => {
    testState.issue = CHAT_ISSUE;
    const sent = new Date(Date.now() - 300).toISOString();
    testState.comments = [{
      id: "first-reset", companyId: COMPANY_ID, issueId: CHAT_ISSUE.id, authorType: "user", authorAgentId: null,
      authorUserId: testState.userId, body: "/new", clientRequestId: "first", createdAt: sent, updatedAt: sent,
    }];
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    testState.postCommentDelay = () => pending;
    const anchors = () => Array.from(container.querySelectorAll('[data-thread-anchor]'))
      .filter(row => row.textContent?.includes("/new")).map(row => row.getAttribute("data-thread-anchor"));
    await renderChat(CHAT_ISSUE);
    expect(anchors()).toEqual(["first-reset"]);
    await setEditorValue("/new");
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]')!.click());
    const waiting = anchors();
    try {
      expect(waiting).toEqual(["first-reset", expect.stringMatching(/^optimistic-/)]);
    } finally {
      await act(async () => release());
    }
    await flush();
    expect(anchors().sort()).toEqual(waiting.sort());
  });

  it("lets the user stop a just-sent chat message before liveRuns arrives while typing a follow-up draft", async () => {
    let releaseCommentPost!: () => void;
    testState.issue = CHAT_ISSUE;
    testState.postCommentDelay = () => new Promise<void>((resolve) => { releaseCommentPost = resolve; });
    await renderChat(CHAT_ISSUE);
    await setEditorValue("That's so ineffective. It");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]')!.click();
    });
    // Optimistic startup is visible before liveRuns returns any run; Stop must already be shown.
    expect(container.textContent).toContain("Getting ready");
    await setEditorValue("it's your job");
    const stop = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]');
    expect(stop).not.toBeNull();
    // Clicking Stop awaits the comment save, discovers the newly queued run, and cancels it.
    await act(async () => {
      stop!.click();
    });
    testState.liveRuns = [{
      id: "run-booting-1",
      status: "queued",
      runtimeMode: "legacy",
      invocationSource: "assignment",
      triggerDetail: null,
      startedAt: null,
      finishedAt: null,
      createdAt: "2026-12-04T15:00:00Z",
      agentId: AGENT.id,
      agentName: AGENT.name,
      adapterType: AGENT.adapterType,
    }];
    await act(async () => { releaseCommentPost(); });
    await flush();
    expect(testState.cancelledRunIds).toEqual(["run-booting-1"]);
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="mock-markdown-editor"]')?.value).toBe("it's your job");
  });

  it("stops the first message of an unsaved draft agent chat using the persisted issue id rather than chat:<agentId>", async () => {
    let releaseCommentPost!: () => void;
    testState.issue = CHAT_ISSUE;
    testState.postCommentDelay = () => new Promise<void>((resolve) => { releaseCommentPost = resolve; });
    const requestedUrls: string[] = [];
    const wrappedFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requestedUrls.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      return wrappedFetch(input, init);
    }) as typeof fetch;

    // Render an unsaved draft conversation (issue=null => agentChatDraft with id="chat:<agentId>").
    await renderChat(null);
    await setEditorValue("Half-finished first message");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]')!.click();
    });
    expect(container.textContent).toContain("Getting ready");
    const stop = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]');
    expect(stop).not.toBeNull();
    await act(async () => {
      stop!.click();
    });
    testState.liveRuns = [{
      id: "run-draft-booting-1",
      status: "queued",
      runtimeMode: "legacy",
      invocationSource: "assignment",
      triggerDetail: null,
      startedAt: null,
      finishedAt: null,
      createdAt: "2026-12-04T15:00:00Z",
      agentId: AGENT.id,
      agentName: AGENT.name,
      adapterType: AGENT.adapterType,
    }];
    await act(async () => { releaseCommentPost(); });
    await flush();
    expect(testState.cancelledRunIds).toEqual(["run-draft-booting-1"]);
    expect(requestedUrls.some((url) => url.includes(`/api/issues/${CHAT_ISSUE.id}/live-runs`))).toBe(true);
    expect(requestedUrls.some((url) => url.includes("/api/issues/chat:"))).toBe(false);
  });

  it("remembers right panel open/closed state per chat and per user across navigation and reload in coordinator mode", async () => {
    const MAYER: Agent = { ...AGENT, id: "agent-mayer", name: "Mayer", urlKey: "mayer" };
    const CODIE: Agent = { ...AGENT, id: "agent-codie", name: "Codie", urlKey: "codie" };
    const MAYER_CHAT: Issue = { ...CHAT_ISSUE, id: "44444444-4444-4444-8444-444444444444", identifier: "PAP-9010", conversationAgentId: MAYER.id };
    const CODIE_CHAT: Issue = { ...CHAT_ISSUE, id: "55555555-5555-4555-8555-555555555555", identifier: "PAP-9011", conversationAgentId: CODIE.id };

    testState.coordinator = true;
    testState.userId = "user-1";
    testState.agent = MAYER;
    testState.issue = MAYER_CHAT;

    // Starts closed on Mayer's chat in Coordinator mode, then user opens it.
    await renderChat(MAYER_CHAT, { agent: MAYER, userId: "user-1" });
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).toBe("true");
    await clickToggle();
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).not.toBe("true");

    // Switching to Codie's chat keeps Codie closed (does not inherit Mayer's open state).
    testState.agent = CODIE;
    testState.issue = CODIE_CHAT;
    await renderChat(CODIE_CHAT, { agent: CODIE, userId: "user-1" });
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).toBe("true");

    // Returning to Mayer's chat (including after a full reload) restores Mayer open.
    testState.agent = MAYER;
    testState.issue = MAYER_CHAT;
    await renderChat(MAYER_CHAT, { agent: MAYER, userId: "user-1", reload: true });
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).not.toBe("true");

    // Different user on Mayer's chat does not inherit user-1's open panel.
    testState.userId = "user-2";
    await renderChat(MAYER_CHAT, { agent: MAYER, userId: "user-2", reload: true });
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).toBe("true");

    // Back to user-1 on Mayer's chat: still open, then explicitly closing persists closed.
    testState.userId = "user-1";
    await renderChat(MAYER_CHAT, { agent: MAYER, userId: "user-1", reload: true });
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).not.toBe("true");
    await clickToggle();
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).toBe("true");

    await renderChat(MAYER_CHAT, { agent: MAYER, userId: "user-1", reload: true });
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("remembers per-chat open/closed state in classic mode without overwriting the global panel preference", async () => {
    const MAYER: Agent = { ...AGENT, id: "agent-mayer", name: "Mayer", urlKey: "mayer" };
    const CODIE: Agent = { ...AGENT, id: "agent-codie", name: "Codie", urlKey: "codie" };
    const MAYER_CHAT: Issue = { ...CHAT_ISSUE, id: "44444444-4444-4444-8444-444444444444", identifier: "PAP-9010", conversationAgentId: MAYER.id };
    const CODIE_CHAT: Issue = { ...CHAT_ISSUE, id: "55555555-5555-4555-8555-555555555555", identifier: "PAP-9011", conversationAgentId: CODIE.id };

    localStorage.setItem("paperclip:panel-visible", "false");
    testState.coordinator = false;
    testState.userId = "user-1";
    testState.agent = MAYER;
    testState.issue = MAYER_CHAT;

    await renderChat(MAYER_CHAT, { agent: MAYER, userId: "user-1" });
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).toBe("true");
    await clickToggle();
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).not.toBe("true");
    expect(localStorage.getItem("paperclip:panel-visible")).toBe("false");

    // Codie still follows the global default (closed).
    testState.agent = CODIE;
    testState.issue = CODIE_CHAT;
    await renderChat(CODIE_CHAT, { agent: CODIE, userId: "user-1", reload: true });
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).toBe("true");

    // Mayer reloads open.
    testState.agent = MAYER;
    testState.issue = MAYER_CHAT;
    await renderChat(MAYER_CHAT, { agent: MAYER, userId: "user-1", reload: true });
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).not.toBe("true");
  });

  it("does not force-open the mobile sheet when returning on a mobile viewport to a chat remembered open on desktop", async () => {
    const MAYER: Agent = { ...AGENT, id: "agent-mayer", name: "Mayer", urlKey: "mayer" };
    const MAYER_CHAT: Issue = { ...CHAT_ISSUE, id: "44444444-4444-4444-8444-444444444444", identifier: "PAP-9010", conversationAgentId: MAYER.id };

    testState.coordinator = true;
    testState.userId = "user-1";
    testState.agent = MAYER;
    testState.issue = MAYER_CHAT;
    testState.isMobile = false;

    await renderChat(MAYER_CHAT, { agent: MAYER, userId: "user-1" });
    await clickToggle();
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).not.toBe("true");

    // Return on mobile: desktop panel stays hidden and mobile sheet does not auto-open.
    testState.isMobile = true;
    await renderChat(MAYER_CHAT, { agent: MAYER, userId: "user-1", reload: true });
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).toBe("true");
    expect(container.querySelector('button[aria-label="Show properties"]')).not.toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("does not overwrite remembered desktop closed state when opening a task reference on mobile", async () => {
    const MAYER: Agent = { ...AGENT, id: "agent-mayer", name: "Mayer", urlKey: "mayer" };
    const MAYER_CHAT: Issue = { ...CHAT_ISSUE, id: "44444444-4444-4444-8444-444444444444", identifier: "PAP-9010", conversationAgentId: MAYER.id };

    testState.coordinator = true;
    testState.userId = "user-1";
    testState.agent = MAYER;
    testState.issue = MAYER_CHAT;
    testState.comments = [{
      id: "comment-task-ref-1",
      companyId: COMPANY_ID,
      issueId: MAYER_CHAT.id,
      authorType: "agent",
      authorAgentId: MAYER.id,
      authorUserId: null,
      body: "Check [PAP-1234](/PAP/issues/PAP-1234) for details.",
      clientRequestId: null,
      presentation: null,
      metadata: null,
      createdAt: "2026-12-04T15:00:00Z",
      updatedAt: "2026-12-04T15:00:00Z",
    }];

    // Explicitly save Mayer's chat right panel as closed on desktop.
    testState.isMobile = false;
    await renderChat(MAYER_CHAT, { agent: MAYER, userId: "user-1" });
    await clickToggle();
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).not.toBe("true");
    await clickToggle();
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).toBe("true");

    // On mobile, open a task reference in the sheet and then close the sheet.
    testState.isMobile = true;
    await renderChat(MAYER_CHAT, { agent: MAYER, userId: "user-1", reload: true });
    const taskLink = container.querySelector<HTMLAnchorElement>('a[href="/PAP/issues/PAP-1234"]');
    expect(taskLink).not.toBeNull();
    await act(async () => {
      taskLink!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    await flush();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await clickToggle();
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // Returning to desktop must keep Mayer's chat panel closed.
    testState.isMobile = false;
    await renderChat(MAYER_CHAT, { agent: MAYER, userId: "user-1", reload: true });
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("forwards conversation.pageContext in POST /api/issues/:id/comments when sending from a project chat", async () => {
    testState.issue = CHAT_ISSUE;
    const commentPayloads: Array<Record<string, unknown>> = [];
    const wrappedFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (init?.method === "POST" && url.includes(`/api/issues/${CHAT_ISSUE.id}/comments`) && typeof init.body === "string") {
        commentPayloads.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return wrappedFetch(input, init);
    }) as typeof fetch;

    const projectContext: MinichatPageContextPayload = {
      kind: "project",
      kindLabel: "Project",
      entityTitle: "Paperclip Core",
      entityId: "project-core-1",
      pageUrl: "/projects/paperclip-core",
      params: [
        { label: "Project", value: "Paperclip Core" },
        { label: "Project ID", value: "project-core-1", mono: true },
      ],
    };

    await renderChat(CHAT_ISSUE, { projectId: "project-core-1", pageContext: projectContext });
    const editor = container.querySelector<HTMLTextAreaElement>('[data-testid="mock-markdown-editor"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(editor, "Audit this project's open tasks");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]')!.click();
    });
    await flush();

    expect(commentPayloads).toHaveLength(1);
    expect(commentPayloads[0]).toEqual(
      expect.objectContaining({
        body: "Audit this project's open tasks",
        pageContext: projectContext,
      }),
    );
  });

  it("opens the chat side panel automatically when navigating directly to a ?tab= deep link even if saved closed", async () => {
    testState.coordinator = true;
    testState.issue = CHAT_ISSUE;
    testState.isMobile = false;

    // First verify the panel starts closed by default in coordinator chat.
    await renderChat(CHAT_ISSUE, { agent: AGENT, userId: "user-1" });
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).toBe("true");

    // Direct navigation to ?tab=artifacts opens the side panel with Artifacts active.
    await renderChat(CHAT_ISSUE, {
      agent: AGENT,
      userId: "user-1",
      reload: true,
      initialEntry: `/PAP/chats/${AGENT.urlKey}?tab=artifacts`,
    });
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).not.toBe("true");
    const activeTab = container.querySelector('[role="tab"][aria-selected="true"]');
    expect(activeTab?.textContent).toBe("Artifacts");
  });
});
