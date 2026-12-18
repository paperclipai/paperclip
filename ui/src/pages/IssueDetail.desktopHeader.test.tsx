// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Issue } from "@paperclipai/shared";
import { BreadcrumbProvider } from "../context/BreadcrumbContext";
import { PanelProvider } from "../context/PanelContext";
import { ThemeProvider } from "../context/ThemeContext";
import { ToastProvider } from "../context/ToastContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { DialogProvider } from "../context/DialogContext";
import { IssueDetail } from "./IssueDetail";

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


const testState = vi.hoisted(() => ({
  issue: null as Issue | null,
}));

vi.mock("../context/SidebarContext", () => ({
  useSidebar: () => ({
    isMobile: false,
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

vi.mock("../hooks/useClassicTaskInterfaceEnabled", () => ({
  useClassicTaskInterfaceEnabled: () => ({ enabled: false, loaded: true }),
}));

vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ enabled: false, loaded: true, userId: "user-1" }),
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
    TaskSidePanel: () => <div data-testid="task-side-panel-sentinel" />,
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
      return json({
        session: { id: "session-1", userId: "user-1" },
        user: { id: "user-1", email: "riley@example.com", name: "Riley Board", image: null },
        sentryDsn: null,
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
      return json([AGENT]);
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


describe("IssueDetail desktop task header", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;
  let restoreFetch: () => void;

  beforeEach(() => {
    testState.issue = BASE_ISSUE;
    localStorage.clear();
    sessionStorage.clear();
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

  async function renderIssue(initialEntry: string) {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ThemeProvider>
            <ToastProvider>
              <DialogProvider>
                <PanelProvider>
                  <BreadcrumbProvider>
                    <MemoryRouter initialEntries={[initialEntry]}>
                      <TooltipProvider>
                        <Routes>
                          <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
                          <Route path="/inbox" element={<div data-testid="inbox-page" />} />
                        </Routes>
                      </TooltipProvider>
                    </MemoryRouter>
                  </BreadcrumbProvider>
                </PanelProvider>
              </DialogProvider>
            </ToastProvider>
          </ThemeProvider>
        </QueryClientProvider>,
      );
    });
    await flush();
  }

  it("shows Archive beside More task actions when the task was opened from the inbox", async () => {
    await renderIssue("/PAP/issues/PAP-6794?from=inbox");

    const titleActions = container.querySelector('[data-slot="task-title-actions"]');
    expect(titleActions).not.toBeNull();
    const archiveButton = titleActions!.querySelector<HTMLButtonElement>('button[aria-label="Archive from inbox"]');
    expect(archiveButton).not.toBeNull();
    expect(titleActions!.querySelector('button[aria-label="More task actions"]')).not.toBeNull();

    await act(async () => {
      archiveButton!.click();
    });
    await flush();

    const archiveCall = vi.mocked(globalThis.fetch).mock.calls.find(([input]) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      return new URL(rawUrl, "http://localhost").pathname === `/api/issues/${BASE_ISSUE.id}/inbox-archive`;
    });
    expect(archiveCall).toBeDefined();
  });

  it("does not show Archive in the task header when the task was not opened from the inbox", async () => {
    await renderIssue("/PAP/issues/PAP-6794");

    const titleActions = container.querySelector('[data-slot="task-title-actions"]');
    expect(titleActions).not.toBeNull();
    expect(titleActions!.querySelector('button[aria-label="More task actions"]')).not.toBeNull();
    expect(titleActions!.querySelector('button[aria-label="Archive from inbox"]')).toBeNull();
  });
});
