// @vitest-environment jsdom
import { act, forwardRef, useImperativeHandle, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Issue } from "@paperclipai/shared";
import { BreadcrumbBar } from "../components/BreadcrumbBar";
import { BreadcrumbProvider } from "../context/BreadcrumbContext";
import { PanelProvider, usePanel } from "../context/PanelContext";
import { ThemeProvider } from "../context/ThemeContext";
import { ToastProvider } from "../context/ToastContext";
import { DialogProvider } from "../context/DialogContext";
import { IssueDetail, TaskDetailSurface } from "./IssueDetail";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";
const AGENT: Agent = {
  id: "agent-worker",
  companyId: COMPANY_ID,
  name: "Worker",
  urlKey: "worker",
  role: "engineer",
  title: "Engineer",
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
  title: "Task workMode visibility test",
  description: "Verify header badge and More task actions workMode controls.",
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
  issueNumber: 101,
  identifier: "TST-101",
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
  workMode: "ask",
  createdAt: new Date("2026-08-01T10:00:00Z"),
  updatedAt: new Date("2026-08-01T10:00:00Z"),
};

const testState = vi.hoisted(() => ({
  issue: null as Issue | null,
  isMobile: false,
  patchedPaths: [] as string[],
  patchedBodies: [] as Array<Record<string, unknown>>,
}));

const stableMocks = vi.hoisted(() => {
  const companyId = "company-1";
  const selectedCompany = { id: companyId, name: "Workspace", issuePrefix: "TST" };
  return {
    setSidebarOpen: vi.fn(),
    toggleSidebar: vi.fn(),
    companyContext: {
      selectedCompanyId: companyId,
      selectedCompany,
      companies: [selectedCompany],
      setSelectedCompanyId: vi.fn(),
    },
    optionalCompanyContext: {
      selectedCompanyId: companyId,
      selectedCompany,
      companies: [selectedCompany],
    },
    pluginSlots: { slots: [] },
    pluginLaunchers: { launchers: [] },
  };
});

vi.mock("../components/MarkdownEditor", () => {
  const MarkdownEditor = forwardRef(function MockMarkdownEditor(
    { value, onChange, placeholder, disabled }: { value: string; onChange: (value: string) => void; placeholder?: string; disabled?: boolean },
    ref: React.ForwardedRef<{ focus: () => void; insertMarkdown?: (value: string) => void }>,
  ) {
    useImperativeHandle(ref, () => ({ focus: () => {}, insertMarkdown: () => {} }));
    return <textarea value={value} placeholder={placeholder} disabled={disabled} onChange={(e) => onChange(e.target.value)} />;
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
    useTaskRunLiveUpdates: () => ({ subscribe: () => () => undefined }),
    useTranscriptLiveStream: () => ({ events: [], connected: false }),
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
    onUpdate,
    mobile,
  }: {
    issue: Issue;
    onUpdate: (data: Record<string, unknown>) => void;
    mobile?: boolean;
  }) => (
    <div
      data-testid={mobile ? "mock-mobile-side-panel" : "mock-desktop-side-panel"}
      data-work-mode={issue.workMode ?? "standard"}
    >
      <button
        type="button"
        data-testid={mobile ? "mock-mobile-panel-set-planning" : "mock-desktop-panel-set-standard"}
        onClick={() => onUpdate({ workMode: mobile ? "planning" : "standard" })}
      >
        Set mode
      </button>
      <button
        type="button"
        data-testid={mobile ? "mock-mobile-panel-set-ask" : "mock-desktop-panel-set-ask"}
        onClick={() => onUpdate({ workMode: "ask" })}
      >
        Set ask
      </button>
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
      return json({ session: { id: "session-1", userId: "user-1" }, user: { id: "user-1", email: "user@example.com", name: "Operator", image: null }, sentryDsn: null });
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
    if (pathname === `/api/companies/${COMPANY_ID}/agents`) return json([AGENT]);
    if (pathname === `/api/companies/${COMPANY_ID}/access/user-directory`) {
      return json({ users: [{ principalId: "user-1", status: "active", user: { name: "Operator" } }] });
    }
    if (method === "PATCH" && /^\/api\/issues\/[^/]+$/.test(pathname)) {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      testState.patchedPaths.push(pathname);
      testState.patchedBodies.push(body);
      testState.issue = {
        ...testState.issue!,
        ...(typeof body.workMode === "string" ? { workMode: body.workMode as Issue["workMode"] } : {}),
      };
      return json(testState.issue);
    }
    if (/^\/api\/issues\/[^/]+$/.test(pathname)) return json(testState.issue ?? BASE_ISSUE);
    if (/^\/api\/issues\/[^/]+\/recent-comments$/.test(pathname)) return json({ comments: [], hasMore: false, latestCommentId: null });
    if (/^\/api\/issues\/[^/]+\/queued-comments$/.test(pathname)) return json({ queues: [], items: [], revision: "rev-1" });
    if (/^\/api\/issues\/[^/]+\/tree-control\/state$/.test(pathname)) return json({ activePauseHold: null });
    if (/^\/api\/issues\/[^/]+\/documents\/plan$/.test(pathname)) return new Response(JSON.stringify({ error: "Not found" }), { status: 404, headers: { "Content-Type": "application/json" } });
    if (/^\/api\/issues\/[^/]+\/(chat-binding|active-run|runner-goal)$/.test(pathname)) return json(null);
    if (/^\/api\/companies\/[^/]+\/email\/tasks\/[^/]+$/.test(pathname)) return json(null);
    return json([]);
  }) as typeof fetch;

  return () => {
    globalThis.fetch = originalFetch;
  };
}

describe("IssueDetail workMode visibility and switching", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;
  let restoreFetch: () => void;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    testState.issue = { ...BASE_ISSUE, workMode: "ask" };
    testState.isMobile = false;
    testState.patchedPaths = [];
    testState.patchedBodies = [];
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

  function PanelOutlet() {
    const { panelContent } = usePanel();
    return <>{panelContent}</>;
  }

  function renderPage(node: ReactNode = (
    <Routes>
      <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
    </Routes>
  )) {
    return (
      <QueryClientProvider client={client}>
        <ThemeProvider>
          <ToastProvider>
            <DialogProvider>
              <PanelProvider>
                <BreadcrumbProvider>
                  <MemoryRouter initialEntries={["/TST/issues/TST-101"]}>
                    {node}
                    <PanelOutlet />
                  </MemoryRouter>
                </BreadcrumbProvider>
              </PanelProvider>
            </DialogProvider>
          </ToastProvider>
        </ThemeProvider>
      </QueryClientProvider>
    );
  }

  it("shows an interactive header badge and More task actions mode options under the task chat shell", async () => {
    await act(async () => {
      root.render(renderPage());
    });
    await flush();

    const headerBadge = container.querySelector<HTMLButtonElement>('[data-testid="issue-header-work-mode"]');
    expect(headerBadge).not.toBeNull();
    expect(headerBadge?.textContent).toContain("Ask mode");

    await act(async () => {
      headerBadge!.click();
    });
    await flush();

    const askHeaderOption = document.querySelector<HTMLButtonElement>('[data-testid="issue-header-work-mode-option-ask"]');
    expect(askHeaderOption?.className.split(" ")).toContain("bg-selected");
    expect(askHeaderOption?.className.split(" ")).toContain("text-foreground");
    expect(askHeaderOption?.className.split(" ")).not.toContain("bg-accent");

    const autoHeaderOption = document.querySelector<HTMLButtonElement>('[data-testid="issue-header-work-mode-option-standard"]');
    expect(autoHeaderOption).not.toBeNull();
    await act(async () => {
      autoHeaderOption!.click();
    });
    await flush();
    expect(testState.patchedBodies.at(-1)).toEqual({ workMode: "standard" });

    const moreButton = container.querySelector<HTMLButtonElement>('button[aria-label="More task actions"]')!;
    await act(async () => {
      moreButton.click();
    });
    await flush();

    const standardMenuOption = document.querySelector<HTMLButtonElement>('[data-testid="issue-more-work-mode-standard"]');
    expect(standardMenuOption?.className.split(" ")).toContain("bg-selected");
    expect(standardMenuOption?.className.split(" ")).toContain("text-foreground");
    expect(standardMenuOption?.className.split(" ")).not.toContain("bg-accent");

    const planMenuOption = document.querySelector<HTMLButtonElement>('[data-testid="issue-more-work-mode-planning"]');
    expect(planMenuOption).not.toBeNull();
    await act(async () => {
      planMenuOption!.click();
    });
    await flush();
    expect(testState.patchedBodies.at(-1)).toEqual({ workMode: "planning" });
  });

  it("displays Skill test in the header and allows recovering back to Auto mode", async () => {
    testState.issue = { ...BASE_ISSUE, workMode: "skill_test" };
    await act(async () => {
      root.render(renderPage());
    });
    await flush();

    const headerBadge = container.querySelector<HTMLButtonElement>('[data-testid="issue-header-work-mode"]');
    expect(headerBadge).not.toBeNull();
    expect(headerBadge?.textContent).toContain("Skill test");

    await act(async () => {
      headerBadge!.click();
    });
    await flush();

    const autoOption = document.querySelector<HTMLButtonElement>('[data-testid="issue-header-work-mode-option-standard"]');
    expect(autoOption).not.toBeNull();
    await act(async () => {
      autoOption!.click();
    });
    await flush();
    expect(testState.patchedBodies.at(-1)).toEqual({ workMode: "standard" });
  });

  it("updates desktop TaskSidePanel panelIssue on workMode-only changes so Properties reflects the new mode and can switch back", async () => {
    await act(async () => {
      root.render(renderPage());
    });
    await flush();

    const desktopPanel = () => container.querySelector<HTMLElement>('[data-testid="mock-desktop-side-panel"]');
    expect(desktopPanel()?.getAttribute("data-work-mode")).toBe("ask");

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="mock-desktop-panel-set-standard"]')!.click();
    });
    await flush();
    expect(testState.patchedBodies.at(-1)).toEqual({ workMode: "standard" });
    expect(desktopPanel()?.getAttribute("data-work-mode")).toBe("standard");

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="mock-desktop-panel-set-ask"]')!.click();
    });
    await flush();
    expect(testState.patchedBodies.at(-1)).toEqual({ workMode: "ask" });
    expect(desktopPanel()?.getAttribute("data-work-mode")).toBe("ask");
  });

  it("routes mobile Properties workMode updates to draft state on an unsaved Agent Chat without PATCHing /issues/undefined", async () => {
    testState.isMobile = true;
    const ensureIssue = vi.fn(async () => BASE_ISSUE);

    await act(async () => {
      root.render(
        renderPage(
          <>
            <BreadcrumbBar showPropertiesToggle />
            <TaskDetailSurface
              conversation={{
                agent: AGENT,
                issue: null,
                ensureIssue,
              }}
            />
          </>,
        ),
      );
    });
    await flush();

    const mobilePropsButton = container.querySelector<HTMLButtonElement>('button[aria-label="Show properties"]');
    expect(mobilePropsButton).not.toBeNull();
    await act(async () => {
      mobilePropsButton!.click();
    });
    await flush();

    const setPlanningBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="mock-mobile-panel-set-planning"]');
    expect(setPlanningBtn).not.toBeNull();

    await act(async () => {
      setPlanningBtn!.click();
    });
    await flush();

    expect(testState.patchedPaths).toEqual([]);
    expect(testState.patchedBodies).toEqual([]);
    expect(ensureIssue).not.toHaveBeenCalled();
    expect(document.body.querySelector<HTMLElement>('[data-testid="mock-mobile-side-panel"]')?.getAttribute("data-work-mode")).toBe("planning");

    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-testid="mock-mobile-panel-set-ask"]')!.click();
    });
    await flush();

    expect(testState.patchedPaths).toEqual([]);
    expect(testState.patchedBodies).toEqual([]);
    expect(ensureIssue).not.toHaveBeenCalled();
    expect(document.body.querySelector<HTMLElement>('[data-testid="mock-mobile-side-panel"]')?.getAttribute("data-work-mode")).toBe("ask");
  });
});
