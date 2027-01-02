// @vitest-environment jsdom
import { act, forwardRef, useImperativeHandle, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Issue } from "@paperclipai/shared";
import { BreadcrumbBar } from "../components/BreadcrumbBar";
import { BreadcrumbProvider } from "../context/BreadcrumbContext";
import { PanelProvider } from "../context/PanelContext";
import { ThemeProvider } from "../context/ThemeContext";
import { ToastProvider, useToastState } from "../context/ToastContext";
import { DialogProvider } from "../context/DialogContext";
import { getRecentTasksStorageKey, readRecentTasks, recordRecentTask, resetRecentTasksForTests } from "../lib/recent-tasks";
import { IssueDetail, TaskDetailSurface } from "./IssueDetail";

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
  isMobile: true,
  issue: null as Issue | null,
  issuesByRef: {} as Record<string, Issue>,
  chatBinding: null as Record<string, unknown> | null,
  onPostComment: null as ((pathname: string, init?: RequestInit) => Promise<Response> | Response) | null,
  onPatchIssue: null as ((pathname: string, init?: RequestInit) => Promise<Response> | Response) | null,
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
    pluginSlots: { slots: [] },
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
      return json({ session: { id: "session-1", userId: "user-1" }, user: { id: "user-1", email: "riley@example.com", name: "Riley Board", image: null } });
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

describe("IssueDetail & AgentChat mobile parity", () => {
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
                    {children}
                  </MemoryRouter>
                </BreadcrumbProvider>
              </PanelProvider>
            </DialogProvider>
          </ToastProvider>
        </ThemeProvider>
      </QueryClientProvider>
    );
  }

  it("exposes mobile Properties sheet trigger, BreadcrumbBar properties toggle, and More task actions menu on Streamlined IssueDetail", async () => {
    await act(async () => {
      root.render(
        <Harness initialEntry="/PAP/issues/PAP-6794">
          <BreadcrumbBar showPropertiesToggle={false} />
          <Routes>
            <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
          </Routes>
        </Harness>,
      );
    });
    await flush();

    const moreButton = container.querySelector<HTMLButtonElement>('button[aria-label="More task actions"]');
    expect(moreButton).not.toBeNull();
    expect(moreButton!.closest(".hidden")).toBeNull();

    await act(async () => {
      moreButton!.click();
    });
    await flush();
    expect(document.body.textContent).toContain("Add subtask");
    expect(document.body.textContent).toContain("Copy as markdown");
    expect(document.body.textContent).toContain("Hide this task");

    const mobilePropsBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Properties"]');
    expect(mobilePropsBtn).not.toBeNull();
    expect(document.querySelector('[data-testid="mobile-task-side-panel"]')).toBeNull();

    await act(async () => {
      mobilePropsBtn!.click();
    });
    await flush();
    expect(document.querySelector('[data-testid="mobile-task-side-panel"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="task-side-panel-sentinel"]')?.textContent).toContain("PAP-6794");

    const hideToggle = container.querySelector<HTMLButtonElement>('button[aria-label="Hide properties"]');
    expect(hideToggle).not.toBeNull();
    await act(async () => {
      hideToggle!.click();
    });
    await flush();
    expect(document.querySelector('[data-testid="mobile-task-side-panel"]')).toBeNull();

    const showToggle = container.querySelector<HTMLButtonElement>('button[aria-label="Show properties"]');
    expect(showToggle).not.toBeNull();
    await act(async () => {
      showToggle!.click();
    });
    await flush();
    expect(document.querySelector('[data-testid="mobile-task-side-panel"]')).not.toBeNull();
  });

  it("changes task status from the breadcrumb status glyph like the task header", async () => {
    await act(async () => {
      root.render(
        <Harness initialEntry="/PAP/issues/PAP-6794">
          <div data-testid="breadcrumb-host">
            <BreadcrumbBar showPropertiesToggle={false} />
          </div>
          <Routes>
            <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
          </Routes>
        </Harness>,
      );
    });
    await flush();

    const breadcrumbHost = container.querySelector('[data-testid="breadcrumb-host"]')!;
    const statusTrigger = breadcrumbHost.querySelector<HTMLButtonElement>('button[aria-label^="Change status"]');
    expect(statusTrigger).not.toBeNull();

    await act(async () => {
      statusTrigger!.click();
    });
    await flush();
    const doneOption = Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
      .find((button) => button.textContent?.trim().endsWith("Done") && button.closest("[data-radix-popper-content-wrapper]"));
    expect(doneOption).toBeDefined();

    await act(async () => {
      doneOption!.click();
    });
    await flush();

    const patchCall = vi.mocked(globalThis.fetch).mock.calls.find(([input, init]) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      return (init?.method ?? "GET").toUpperCase() === "PATCH"
        && new URL(rawUrl, "http://localhost").pathname.startsWith("/api/issues/");
    });
    expect(patchCall).toBeDefined();
    expect(JSON.parse(String(patchCall![1]!.body))).toMatchObject({ status: "done" });
  });

  it("sets status from the s chord on task detail, lets it expire after 1.2s, and leaves other keys alone", async () => {
    await act(async () => {
      root.render(
        <Harness initialEntry="/PAP/issues/PAP-6794">
          <Routes>
            <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
          </Routes>
        </Harness>,
      );
    });
    await flush();

    const press = (key: string) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      document.body.dispatchEvent(event);
      return event;
    };
    const patchBodies = () => vi.mocked(globalThis.fetch).mock.calls
      .filter(([input, init]) => {
        const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        return (init?.method ?? "GET").toUpperCase() === "PATCH"
          && new URL(rawUrl, "http://localhost").pathname.startsWith("/api/issues/");
      })
      .map(([, init]) => JSON.parse(String(init!.body)));

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      press("s");
      vi.advanceTimersByTime(1300);
      expect(press("d").defaultPrevented).toBe(false);

      press("s");
      expect(press("c").defaultPrevented).toBe(false);
    } finally {
      vi.useRealTimers();
    }
    await flush();
    expect(patchBodies()).toEqual([]);

    await act(async () => {
      press("s");
      expect(press("t").defaultPrevented).toBe(true);
    });
    await flush();
    expect(patchBodies()).toEqual([expect.objectContaining({ status: "todo" })]);
  });

  it("returns to the inbox without a toast after archiving from task detail", async () => {
    function InboxAfterArchive() {
      const toasts = useToastState();
      return <div data-testid="archive-result">{JSON.stringify(toasts.map((toast) => toast.title))}</div>;
    }

    await act(async () => {
      root.render(
        <Harness initialEntry="/PAP/issues/PAP-6794?from=inbox">
          <Routes>
            <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
            <Route path="/inbox" element={<InboxAfterArchive />} />
          </Routes>
        </Harness>,
      );
    });
    await flush();

    const moreButton = container.querySelector<HTMLButtonElement>('button[aria-label="More task actions"]');
    expect(moreButton).not.toBeNull();
    await act(async () => {
      moreButton!.click();
    });
    const archiveButton = Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
      .find((button) => button.textContent?.trim() === "Archive from inbox");
    expect(archiveButton).toBeDefined();
    await act(async () => {
      archiveButton!.click();
    });
    await flush();

    expect(container.querySelector('[data-testid="archive-result"]')?.textContent).toBe("[]");
  });

  it("opens the mobile properties Sheet when clicking Show properties on mobile AgentChat", async () => {
    testState.issue = CHAT_ISSUE;

    await act(async () => {
      root.render(
        <Harness initialEntry="/PAP/chats/chief-of-staff">
          <BreadcrumbBar showPropertiesToggle />
          <TaskDetailSurface
            conversation={{
              agent: AGENT,
              issue: CHAT_ISSUE,
              ensureIssue: async () => CHAT_ISSUE,
            }}
          />
        </Harness>,
      );
    });
    await flush();

    const showToggle = container.querySelector<HTMLButtonElement>('button[aria-label="Show properties"]');
    expect(showToggle).not.toBeNull();
    expect(document.querySelector('[data-testid="mobile-task-side-panel"]')).toBeNull();

    await act(async () => {
      showToggle!.click();
    });
    await flush();

    expect(document.querySelector('[data-testid="mobile-task-side-panel"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="task-side-panel-sentinel"]')?.textContent).toContain("PAP-9001");
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Hide properties"]')).not.toBeNull();
  });

  it("tracks visualViewport height and keyboard state on the portalled mobile task side panel", async () => {
    testState.issue = CHAT_ISSUE;
    const viewport = Object.assign(new EventTarget(), { height: 695, offsetTop: 0, scale: 1 });
    const prevClientHeight = Object.getOwnPropertyDescriptor(document.documentElement, "clientHeight");
    Object.defineProperty(document.documentElement, "clientHeight", { configurable: true, value: 695 });
    vi.stubGlobal("visualViewport", viewport);

    try {
      await act(async () => {
        root.render(
          <Harness initialEntry="/PAP/chats/chief-of-staff">
            <BreadcrumbBar showPropertiesToggle />
            <TaskDetailSurface
              conversation={{
                agent: AGENT,
                issue: CHAT_ISSUE,
                ensureIssue: async () => CHAT_ISSUE,
              }}
            />
          </Harness>,
        );
      });
      await flush();

      const showToggle = container.querySelector<HTMLButtonElement>('button[aria-label="Show properties"]');
      expect(showToggle).not.toBeNull();
      await act(async () => {
        showToggle!.click();
      });
      await flush();

      const sheet = document.querySelector<HTMLElement>('[data-testid="mobile-task-side-panel"]');
      expect(sheet).not.toBeNull();
      expect(sheet!.dataset.mobile).toBe("true");
      expect(sheet!.style.getPropertyValue("--mobile-chat-viewport-height")).toBe("695px");
      expect(sheet!.dataset.keyboardOpen).toBeUndefined();

      await act(async () => {
        viewport.height = 358;
        viewport.dispatchEvent(new Event("resize"));
      });
      expect(sheet!.style.getPropertyValue("--mobile-chat-viewport-height")).toBe("358px");
      expect(sheet!.dataset.keyboardOpen).toBe("true");

      await act(async () => {
        viewport.height = 695;
        viewport.dispatchEvent(new Event("resize"));
      });
      expect(sheet!.style.getPropertyValue("--mobile-chat-viewport-height")).toBe("695px");
      expect(sheet!.dataset.keyboardOpen).toBeUndefined();
    } finally {
      if (prevClientHeight) {
        Object.defineProperty(document.documentElement, "clientHeight", prevClientHeight);
      } else {
        Reflect.deleteProperty(document.documentElement, "clientHeight");
      }
      vi.unstubAllGlobals();
    }
  });

  it("does not move an existing Recents task to the top when opened passively", async () => {
    const storageKey = getRecentTasksStorageKey(COMPANY_ID, "user-1");
    const newerIssue: Issue = {
      ...BASE_ISSUE,
      id: "33333333-3333-4333-8333-333333333333",
      identifier: "PAP-6795",
      title: "Newer active task",
      updatedAt: new Date("2026-08-02T12:00:00Z"),
    };
    recordRecentTask(BASE_ISSUE, "user-1", 1_000);
    recordRecentTask(newerIssue, "user-1", 2_000);

    await act(async () => {
      root.render(
        <Harness initialEntry="/PAP/issues/PAP-6794">
          <Routes>
            <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
          </Routes>
        </Harness>,
      );
    });
    await flush();

    const entries = readRecentTasks(storageKey, COMPANY_ID);
    expect(entries.map((entry) => entry.id)).toEqual([newerIssue.id, BASE_ISSUE.id]);
    expect(entries[1]?.recordedAt).toBe(1_000);
  });

  it("promotes a Recents task when the user posts a comment and preserves promotion across navigation", async () => {
    const storageKey = getRecentTasksStorageKey(COMPANY_ID, "user-1");
    const newerIssue: Issue = {
      ...BASE_ISSUE,
      id: "33333333-3333-4333-8333-333333333333",
      identifier: "PAP-6795",
      title: "Newer active task",
      updatedAt: new Date("2026-08-02T12:00:00Z"),
    };
    testState.issuesByRef = {
      "PAP-6794": BASE_ISSUE,
      [BASE_ISSUE.id]: BASE_ISSUE,
      "PAP-6795": newerIssue,
      [newerIssue.id]: newerIssue,
    };
    recordRecentTask(BASE_ISSUE, "user-1", 1_000);
    recordRecentTask(newerIssue, "user-1", 2_000);

    const commentCreatedAt = "2026-08-03T12:00:00.000Z";
    let resolveCommentPost: ((response: Response) => void) | null = null;
    testState.onPostComment = () =>
      new Promise<Response>((resolve) => {
        resolveCommentPost = resolve;
      });

    let navigateTo: ((to: string) => void) | null = null;
    function NavigationCapture() {
      navigateTo = useNavigate();
      return null;
    }

    await act(async () => {
      root.render(
        <Harness initialEntry="/PAP/issues/PAP-6794">
          <NavigationCapture />
          <Routes>
            <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
          </Routes>
        </Harness>,
      );
    });
    await flush();

    // Passive open kept the existing order intact.
    expect(readRecentTasks(storageKey, COMPANY_ID).map((entry) => entry.id)).toEqual([
      newerIssue.id,
      BASE_ISSUE.id,
    ]);

    const editor = container.querySelector<HTMLTextAreaElement>('[data-testid="mock-markdown-editor"]');
    expect(editor).not.toBeNull();
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      setValue?.call(editor, "Explicit follow-up comment");
      editor!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush();

    const sendButton = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]');
    expect(sendButton).not.toBeNull();
    expect(sendButton!.disabled).toBe(false);

    await act(async () => {
      sendButton!.click();
    });
    await flush();
    expect(resolveCommentPost).not.toBeNull();

    // Navigate to another task before the comment POST resolves.
    await act(async () => {
      navigateTo!("/PAP/issues/PAP-6795");
    });
    await flush();

    await act(async () => {
      resolveCommentPost!(
        new Response(
          JSON.stringify({
            id: "44444444-4444-4444-8444-444444444444",
            companyId: COMPANY_ID,
            issueId: BASE_ISSUE.id,
            authorAgentId: null,
            authorUserId: "user-1",
            body: "Explicit follow-up comment",
            createdAt: commentCreatedAt,
            updatedAt: commentCreatedAt,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    });
    await flush();

    const entries = readRecentTasks(storageKey, COMPANY_ID);
    expect(entries.map((entry) => entry.id)).toEqual([BASE_ISSUE.id, newerIssue.id]);
    expect(entries[0]?.recordedAt).toBe(new Date(commentCreatedAt).getTime());
  });

  it("renders the human approval decision card on an in-review issue and submits a fenced approval in one PATCH", async () => {
    const stageId = "77777777-7777-4777-8777-777777777777";
    const stageAttemptId = "99999999-9999-4999-8999-999999999999";
    const approvalIssue: Issue = {
      ...BASE_ISSUE,
      status: "in_review",
      assigneeAgentId: null,
      assigneeUserId: "user-1",
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageAttemptId: stageAttemptId,
        currentStageIndex: 0,
        currentStageType: "approval",
        currentParticipant: { type: "user", agentId: null, userId: "user-1" },
        returnAssignee: { type: "agent", agentId: AGENT.id, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    testState.issue = approvalIssue;
    testState.issuesByRef = {
      [approvalIssue.id]: approvalIssue,
      [approvalIssue.identifier!]: approvalIssue,
    };

    const patchPayloads: Array<Record<string, unknown>> = [];
    testState.onPatchIssue = (_pathname, init) => {
      const payload = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
      patchPayloads.push(payload);
      const updatedIssue: Issue = {
        ...approvalIssue,
        status: "done",
        executionState: {
          ...approvalIssue.executionState!,
          status: "completed",
          currentStageAttemptId: null,
          completedStageIds: [stageId],
          lastDecisionOutcome: "approved",
        },
      };
      testState.issue = updatedIssue;
      testState.issuesByRef[approvalIssue.id] = updatedIssue;
      testState.issuesByRef[approvalIssue.identifier!] = updatedIssue;
      return new Response(
        JSON.stringify({
          ...updatedIssue,
          changes: { status: { from: "in_review", to: "done" } },
          comment: {
            id: "88888888-8888-4888-8888-888888888888",
            companyId: COMPANY_ID,
            issueId: approvalIssue.id,
            authorAgentId: null,
            authorUserId: "user-1",
            body: String(payload.comment ?? ""),
            createdAt: "2026-08-03T12:00:00.000Z",
            updatedAt: "2026-08-03T12:00:00.000Z",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    await act(async () => {
      root.render(
        <Harness initialEntry="/PAP/issues/PAP-6794">
          <Routes>
            <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
          </Routes>
        </Harness>,
      );
    });
    await flush();

    const card = container.querySelector('[data-testid="execution-stage-decision-card"]');
    const note = container.querySelector<HTMLTextAreaElement>('[data-testid="execution-stage-decision-note"]');
    const approveBtn = container.querySelector<HTMLButtonElement>('[data-testid="execution-stage-approve"]');
    expect(card).not.toBeNull();
    expect(note).not.toBeNull();
    expect(approveBtn?.disabled).toBe(true);

    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      setValue?.call(note, "Approved for Cloud rollout.");
      note!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush();
    expect(approveBtn?.disabled).toBe(false);

    await act(async () => {
      approveBtn!.click();
    });
    await flush();

    expect(patchPayloads).toEqual([
      {
        status: "done",
        comment: "Approved for Cloud rollout.",
        expectedExecutionStageId: stageId,
        expectedExecutionStageAttemptId: stageAttemptId,
      },
    ]);
    expect(container.querySelector('[data-testid="execution-stage-decision-card"]')).toBeNull();
    expect(container.textContent).toContain("Approved for Cloud rollout.");
  });

  it("redirects status-picker Done and In Progress selections and the side-panel jump action to the decision note without a comment-less PATCH", async () => {
    const stageId = "77777777-7777-4777-8777-777777777777";
    const stageAttemptId = "99999999-9999-4999-8999-999999999999";
    const approvalIssue: Issue = {
      ...BASE_ISSUE,
      status: "in_review",
      assigneeAgentId: null,
      assigneeUserId: "user-1",
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageAttemptId: stageAttemptId,
        currentStageIndex: 0,
        currentStageType: "approval",
        currentParticipant: { type: "user", agentId: null, userId: "user-1" },
        returnAssignee: { type: "agent", agentId: AGENT.id, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
    testState.issue = approvalIssue;
    testState.issuesByRef = {
      [approvalIssue.id]: approvalIssue,
      [approvalIssue.identifier!]: approvalIssue,
    };

    const patchPayloads: Array<Record<string, unknown>> = [];
    testState.onPatchIssue = (_pathname, init) => {
      const payload = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
      patchPayloads.push(payload);
      return new Response(
        JSON.stringify({ ...approvalIssue, ...payload, changes: {} }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    await act(async () => {
      root.render(
        <Harness initialEntry="/PAP/issues/PAP-6794">
          <BreadcrumbBar showPropertiesToggle={false} />
          <Routes>
            <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
          </Routes>
        </Harness>,
      );
    });
    await flush();

    const note = container.querySelector<HTMLTextAreaElement>('[data-testid="execution-stage-decision-note"]')!;
    const statusTrigger = container.querySelector<HTMLButtonElement>('button[aria-label^="Change status"]')!;
    expect(note).not.toBeNull();
    expect(statusTrigger).not.toBeNull();

    // Selecting Done in the status picker focuses the decision note without issuing a PATCH.
    await act(async () => {
      statusTrigger.click();
    });
    await flush();
    const doneOption = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim().endsWith("Done") && btn.closest("[data-radix-popper-content-wrapper]"),
    );
    expect(doneOption).toBeDefined();
    await act(async () => {
      doneOption!.click();
    });
    await flush();
    expect(patchPayloads).toEqual([]);
    expect(document.activeElement).toBe(note);

    // Selecting In Progress also routes to the decision note when changes can be requested.
    note.blur();
    await act(async () => {
      statusTrigger.click();
    });
    await flush();
    const inProgressOption = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim().endsWith("In Progress") && btn.closest("[data-radix-popper-content-wrapper]"),
    );
    expect(inProgressOption).toBeDefined();
    await act(async () => {
      inProgressOption!.click();
    });
    await flush();
    expect(patchPayloads).toEqual([]);
    expect(document.activeElement).toBe(note);

    // Opening Properties and triggering the wired jump action focuses the decision note.
    note.blur();
    const mobilePropsBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Properties"]')!;
    await act(async () => {
      mobilePropsBtn.click();
    });
    await flush();
    const jumpBtn = document.querySelector<HTMLButtonElement>('[data-testid="mock-side-panel-focus-decision"]')!;
    expect(jumpBtn).not.toBeNull();
    await act(async () => {
      jumpBtn.click();
    });
    await flush();
    expect(document.activeElement).toBe(note);
  });

  it("renders the external connection banner once inside the scrollable thread header on mobile and preserves unsent drafts across breakpoint changes", async () => {
    testState.chatBinding = {
      endpointId: "endpoint-gh",
      provider: "github",
      botLabel: "Paperclip",
      externalLabel: "paperclipai/paperclip",
      externalUrl: "https://github.com/paperclipai/paperclip/pull/24464",
      conversationId: "conv-gh",
      publicationState: null,
      assignedAgentLocked: true,
    };

    const renderPage = () => (
      <Harness initialEntry="/PAP/issues/PAP-6794">
        <BreadcrumbBar showPropertiesToggle={false} />
        <Routes>
          <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
        </Routes>
      </Harness>
    );

    await act(async () => {
      root.render(renderPage());
    });
    await flush();

    const mobileBanners = container.querySelectorAll('section[aria-label="External conversation"]');
    const threadHeader = container.querySelector('[data-testid="task-chat-thread-header"]');
    expect(mobileBanners).toHaveLength(1);
    expect(threadHeader).not.toBeNull();
    expect(threadHeader?.contains(mobileBanners[0] ?? null)).toBe(true);

    // Open the composer and type an unsent draft on mobile.
    const sendButton = Array.from(mobileBanners[0]!.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Send to channel",
    )!;
    await act(async () => {
      sendButton.click();
    });
    await flush();

    const mobileTextarea = container.querySelector<HTMLTextAreaElement>("#external-board-update");
    expect(mobileTextarea).not.toBeNull();
    const setNativeValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      setNativeValue?.call(mobileTextarea, "Draft update before rotation");
      mobileTextarea!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush();
    expect(mobileTextarea?.value).toBe("Draft update before rotation");

    // Crossing the 768px breakpoint moves the banner out of the thread header without losing the draft.
    testState.isMobile = false;
    await act(async () => {
      root.render(renderPage());
    });
    await flush();

    const desktopBanners = container.querySelectorAll('section[aria-label="External conversation"]');
    const desktopThreadHeader = container.querySelector('[data-testid="task-chat-thread-header"]');
    expect(desktopBanners).toHaveLength(1);
    expect(desktopThreadHeader).not.toBeNull();
    expect(desktopThreadHeader?.contains(desktopBanners[0] ?? null)).toBe(false);
    const desktopTextarea = container.querySelector<HTMLTextAreaElement>("#external-board-update");
    expect(desktopTextarea).not.toBeNull();
    expect(desktopTextarea?.value).toBe("Draft update before rotation");
  });

  it.each([
    { label: "mobile", isMobile: true },
    { label: "desktop", isMobile: false },
  ])("renders only one working scroll-to-latest button above the composer on $label", async ({ isMobile }) => {
    testState.isMobile = isMobile;
    const origInnerHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 500 });
    const scrollHeightSpy = vi.spyOn(document.documentElement, "scrollHeight", "get").mockReturnValue(2000);

    try {
      await act(async () => {
        root.render(
          <Harness initialEntry="/PAP/issues/PAP-6794">
            <main id="main-content" style={{ overflowY: isMobile ? "visible" : "auto" }}>
              <Routes>
                <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
              </Routes>
            </main>
          </Harness>,
        );
      });
      await flush();

      const main = document.getElementById("main-content")!;
      Object.defineProperty(main, "clientHeight", { configurable: true, value: 500 });
      Object.defineProperty(main, "scrollHeight", { configurable: true, value: 2000 });
      await act(async () => {
        main.dispatchEvent(new Event("scroll"));
        window.dispatchEvent(new Event("scroll"));
      });
      await flush();

      const scroller = container.querySelector<HTMLElement>('[data-testid="task-chat-scroller"]');
      expect(scroller).not.toBeNull();
      Object.defineProperty(scroller!, "clientHeight", { configurable: true, value: 300 });
      Object.defineProperty(scroller!, "scrollHeight", { configurable: true, value: 1400 });
      scroller!.scrollTop = 0;
      await act(async () => {
        scroller!.dispatchEvent(new Event("scroll"));
      });
      await flush();

      const scrollButtons = document.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Scroll to latest"], button[aria-label="Scroll to bottom"]',
      );
      expect(scrollButtons).toHaveLength(1);
      expect(scrollButtons[0]!.getAttribute("aria-label")).toBe("Scroll to latest");

      const dock = container.querySelector('[data-testid="task-chat-composer-dock"]');
      expect(dock?.querySelector('button[aria-label="Scroll to bottom"]')).toBeNull();

      await act(async () => {
        scrollButtons[0]!.click();
      });
      expect(scroller!.scrollTop).toBe(1400);
    } finally {
      scrollHeightSpy.mockRestore();
      Object.defineProperty(window, "innerHeight", { configurable: true, value: origInnerHeight });
    }
  });
});
