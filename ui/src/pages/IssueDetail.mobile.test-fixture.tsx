import { act, forwardRef, useImperativeHandle, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, vi } from "vitest";
import type { Agent, Issue } from "@paperclipai/shared";
import { BreadcrumbProvider } from "../context/BreadcrumbContext";
import { PanelProvider, usePanel } from "../context/PanelContext";
import { ThemeProvider } from "../context/ThemeContext";
import { ToastProvider } from "../context/ToastContext";
import { DialogProvider } from "../context/DialogContext";
import { resetRecentTasksForTests } from "../lib/recent-tasks";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

export const COMPANY_ID = "company-1";
export const AGENT: Agent = {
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

export const BASE_ISSUE: Issue = {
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

export const CHAT_ISSUE: Issue = {
  ...BASE_ISSUE,
  id: "22222222-2222-4222-8222-222222222222",
  identifier: "PAP-9001",
  title: "Chat with Chief of Staff",
  conversationAgentId: AGENT.id,
};

const testState = vi.hoisted(() => ({
  isMobile: true,
  issue: null as Issue | null,
  issuesByRef: {} as Record<string, Issue>,
  chatBinding: null as Record<string, unknown> | null,
  onPostComment: null as ((pathname: string, init?: RequestInit) => Promise<Response> | Response) | null,
  onPatchIssue: null as ((pathname: string, init?: RequestInit) => Promise<Response> | Response) | null,
  classicTaskInterface: false,
  pluginSlots: [] as unknown[],
}));

const stableMocks = vi.hoisted(() => {
  const companyId = "company-1";
  const selectedCompany = { id: companyId, name: "Paperclip", issuePrefix: "PAP" };
  const companies = [selectedCompany];
  return {
    setSidebarOpen: vi.fn(),
    toggleSidebar: vi.fn(),
    companyContext: {
      selectedCompanyId: companyId,
      selectedCompany,
      companies,
      setSelectedCompanyId: vi.fn(),
    },
    optionalCompanyContext: {
      selectedCompanyId: companyId,
      selectedCompany,
      companies,
    },
    pluginSlots: { get slots() { return testState.pluginSlots; } },
    pluginLaunchers: { launchers: [] },
  };
});

vi.mock("../components/MarkdownEditor", () => {
  const MarkdownEditor = forwardRef(function MockMarkdownEditor(
    {
      value,
      onChange,
      placeholder,
      disabled,
    }: {
      value: string;
      onChange: (value: string) => void;
      placeholder?: string;
      disabled?: boolean;
    },
    ref: React.ForwardedRef<{ focus: () => void; insertMarkdown?: (value: string) => void }>,
  ) {
    useImperativeHandle(ref, () => ({
      focus: () => {},
      insertMarkdown: () => {},
    }));
    return (
      <textarea
        data-testid="mock-markdown-editor"
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  });
  return { MarkdownEditor };
});

vi.mock("../context/SidebarContext", () => ({
  useSidebar: () => ({
    isMobile: testState.isMobile,
    sidebarOpen: false,
    setSidebarOpen: stableMocks.setSidebarOpen,
    toggleSidebar: stableMocks.toggleSidebar,
  }),
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => stableMocks.companyContext,
  useOptionalCompany: () => stableMocks.optionalCompanyContext,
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

vi.mock("../hooks/useClassicTaskInterfaceEnabled", () => ({
  useClassicTaskInterfaceEnabled: () => ({ enabled: testState.classicTaskInterface, loaded: true }),
}));

vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ enabled: false, loaded: true, userId: "user-1" }),
}));

vi.mock("@/plugins/slots", () => ({
  usePluginSlots: () => stableMocks.pluginSlots,
  PluginSlotOutlet: () => null,
  PluginSlotMount: () => null,
}));

vi.mock("@/plugins/launchers", () => ({
  usePluginLaunchers: () => stableMocks.pluginLaunchers,
  PluginLauncherOutlet: () => null,
}));

vi.mock("../components/task-side-panel", () => ({
  TaskSidePanel: ({
    issue,
    onRequestClose,
    onFocusExecutionDecision,
  }: {
    issue: Issue;
    onRequestClose?: () => void;
    onFocusExecutionDecision?: () => void;
  }) => (
    <div data-testid="task-side-panel-sentinel">
      <span>Side panel for {issue.identifier}</span>
      {onFocusExecutionDecision ? (
        <button
          type="button"
          data-testid="mock-side-panel-focus-decision"
          onClick={onFocusExecutionDecision}
        >
          Record decision
        </button>
      ) : null}
      {onRequestClose ? <button type="button" onClick={onRequestClose}>Close panel</button> : null}
    </div>
  ),
}));

vi.mock("@/lib/router", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return {
    ...actual,
    Link: ({ to, children, ...props }: { to: string; children: ReactNode } & React.ComponentProps<"a">) => (
      <a href={to} {...props}>{children}</a>
    ),
  };
});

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

    if (pathname === "/api/auth/get-session") {
      return json({ session: { id: "session-1", userId: "user-1" }, user: { id: "user-1", email: "riley@example.com", name: "Riley Board", image: null }, sentryDsn: null });
    }
    if (pathname === "/api/instance/settings/experimental") {
      return json({ enableStreamlinedUi: true, enableAgentChat: true, enableChatConnectors: true });
    }
    if (pathname === "/api/workspace-preferences/me") {
      return json({ userId: "user-1", coordinatorWorkspaceEnabled: false, updatedAt: null });
    }
    if (pathname === "/api/cli-auth/me") {
      return json({ source: "local_implicit", isInstanceAdmin: true, companyIds: [COMPANY_ID], memberships: [] });
    }
    if (pathname === `/api/companies/${COMPANY_ID}/agents`) {
      return json([AGENT]);
    }
    if (pathname === `/api/companies/${COMPANY_ID}/access/user-directory`) {
      return json({ users: [{ principalId: "user-1", status: "active", user: { name: "Riley Board" } }] });
    }
    if (method === "POST" && /^\/api\/issues\/[^/]+\/comments$/.test(pathname)) {
      if (testState.onPostComment) {
        return testState.onPostComment(pathname, init);
      }
      const ref = decodeURIComponent(pathname.split("/")[3] ?? "");
      const target = testState.issuesByRef[ref] ?? testState.issue ?? BASE_ISSUE;
      const bodyPayload = typeof init?.body === "string" ? JSON.parse(init.body) as { body?: string } : {};
      return json({
        id: "44444444-4444-4444-8444-444444444441",
        companyId: COMPANY_ID,
        issueId: target.id,
        authorAgentId: null,
        authorUserId: "user-1",
        body: bodyPayload.body ?? "",
        createdAt: "2026-08-03T12:00:00.000Z",
        updatedAt: "2026-08-03T12:00:00.000Z",
      });
    }
    if (method === "PATCH" && /^\/api\/issues\/[^/]+$/.test(pathname)) {
      if (testState.onPatchIssue) {
        return testState.onPatchIssue(pathname, init);
      }
      const ref = decodeURIComponent(pathname.slice("/api/issues/".length));
      const target = testState.issuesByRef[ref] ?? testState.issue ?? BASE_ISSUE;
      const bodyPayload = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
      return json({ ...target, ...bodyPayload, changes: {} });
    }
    if (/^\/api\/issues\/[^/]+$/.test(pathname)) {
      const ref = decodeURIComponent(pathname.slice("/api/issues/".length));
      return json(testState.issuesByRef[ref] ?? testState.issue ?? BASE_ISSUE);
    }
    if (pathname === `/api/issues/${BASE_ISSUE.id}/inbox-archive`) {
      return json({ id: BASE_ISSUE.id, archivedAt: "2026-08-01T11:00:00Z" });
    }
    if (/^\/api\/issues\/[^/]+\/recent-comments$/.test(pathname)) {
      return json({ comments: [], hasMore: false, latestCommentId: null });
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
    if (/^\/api\/issues\/[^/]+\/chat-binding$/.test(pathname)) {
      return json(testState.chatBinding);
    }
    if (/^\/api\/issues\/[^/]+\/(active-run|runner-goal)$/.test(pathname)) {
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

export function setupMobileIssueDetailHarness() {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;
  let restoreFetch: () => void;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    resetRecentTasksForTests();
    testState.issue = BASE_ISSUE;
    testState.issuesByRef = {};
    testState.chatBinding = null;
    testState.onPostComment = null;
    testState.isMobile = true;
    testState.onPatchIssue = null;
    testState.classicTaskInterface = false;
    testState.pluginSlots = [];
    restoreFetch = installMockFetch();
    if (!globalThis.ResizeObserver) {
      globalThis.ResizeObserver = class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } }); // query-error-ok: shared test fixture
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

  function DesktopPanelHost() {
    const { panelContent } = usePanel();
    return <div data-testid="desktop-panel-host">{panelContent}</div>;
  }

  function Harness({ children, initialEntry, renderDesktopPanel = false }: {
    children: ReactNode; initialEntry: string; renderDesktopPanel?: boolean;
  }) {
    return (
      <QueryClientProvider client={client}>
        <ThemeProvider>
          <ToastProvider>
            <DialogProvider>
              <PanelProvider>
                <BreadcrumbProvider>
                  <MemoryRouter initialEntries={[initialEntry]}>
                    {children}
                    {renderDesktopPanel && <DesktopPanelHost />}
                  </MemoryRouter>
                </BreadcrumbProvider>
              </PanelProvider>
            </DialogProvider>
          </ToastProvider>
        </ThemeProvider>
      </QueryClientProvider>
    );
  }

  return { get container() { return container; }, get root() { return root; }, Harness, flush, testState };
}
