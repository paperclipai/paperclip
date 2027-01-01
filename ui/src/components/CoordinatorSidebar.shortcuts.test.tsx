// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, IssueSummary, Project } from "@paperclipai/shared";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SIDEBAR_SHORTCUT_HINT_DELAY_MS } from "@/hooks/useSidebarNumberShortcuts";
import { resetCoordinatorProjectVisitsForTests } from "@/lib/coordinator-recents";
import { queryKeys } from "@/lib/queryKeys";
import { CoordinatorSidebar } from "./CoordinatorSidebar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";
const USER_ID = "user-1";
const TASK_PINNED_ID = "11111111-1111-4111-8111-111111111111";
const DATE = new Date(1_000);

const makeAgent = (id: string) =>
  ({ id, companyId: COMPANY_ID, name: id, urlKey: id, role: "engineer", status: "idle", createdAt: DATE, updatedAt: DATE }) as Agent;
const makeProject = (id: string, name: string) =>
  ({ id, companyId: COMPANY_ID, name, urlKey: id, color: null, icon: null, archivedAt: null, createdAt: DATE, updatedAt: DATE }) as Project;
const makeTask = (id: string, identifier: string, title: string) =>
  ({ id, companyId: COMPANY_ID, identifier, title, status: "done", updatedAt: DATE }) as IssueSummary;

const AGENTS = [makeAgent("codie"), makeAgent("mayer")];
const PROJECTS = [makeProject("alpha", "Alpha Project"), makeProject("beta", "Beta Project")];
const PINNED_TASK = makeTask(TASK_PINNED_ID, "PAP-101", "Set up hourly pull request follow-ups");
const RECENT_TASK = makeTask("22222222-2222-4222-8222-222222222222", "PAP-102", "Investigate and fix failed tests");
let mockAgents: Agent[] = AGENTS;
let mockPinnedTask: IssueSummary = PINNED_TASK;

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: COMPANY_ID,
    selectedCompany: { id: COMPANY_ID, issuePrefix: "PAP", name: "Paperclip" },
  }),
}));
vi.mock("@/api/sidebarPreferences", () => ({
  sidebarPreferencesApi: {
    getPinnedNavigation: () => new Promise(() => {}),
    updatePinnedNavigation: (_companyId: string, data: { pins: string[] }) =>
      Promise.resolve({ pins: data.pins, updatedAt: null }),
  },
}));
vi.mock("@/context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: vi.fn(), openNewProject: vi.fn() }),
}));
vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false, sidebarOpen: true, setSidebarOpen: vi.fn() }),
}));
vi.mock("@/hooks/useAgentChatNavigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useAgentChatNavigation")>()),
  useAgentChatNavigation: () => ({
    companyId: COMPANY_ID,
    userId: USER_ID,
    agents: { data: mockAgents },
    chats: { data: [] },
    session: { isSuccess: true },
  }),
}));
vi.mock("@/hooks/useCoordinatorAttentionCount", () => ({ useCoordinatorAttentionCount: () => 0 }));
vi.mock("@/hooks/useInboxMineIssues", () => ({ useInboxMinePrefetchHandlers: () => ({}) }));
vi.mock("@/hooks/useResponsibilitiesEnabled", () => ({ useResponsibilitiesEnabled: () => ({ enabled: false }) }));
vi.mock("@/hooks/useRecentTasks", () => ({
  useRecentTasks: ({ pinnedTaskIds = [] }: { pinnedTaskIds?: readonly string[] }) => ({
    entries: [{ ...RECENT_TASK, recordedAt: 2_000 }],
    hasMore: false,
    loadMore: vi.fn(),
    pinnedTasks: [mockPinnedTask].filter((task) => pinnedTaskIds.includes(task.id)),
  }),
}));
vi.mock("@/hooks/useRecentTaskOpenWarmup", () => ({ useRecentTaskOpenWarmup: () => {} }));
vi.mock("@/hooks/useIssueNavigationPrefetch", () => ({ useIssueNavigationPrefetch: () => ({}) }));
vi.mock("@/plugins/slots", () => ({
  PluginSlotOutlet: () => null,
}));

vi.mock("@/plugins/launchers", () => ({
  PluginLauncherOutlet: () => null,
}));

vi.mock("./SidebarCompanyMenu", () => ({ SidebarCompanyMenu: () => null }));

let currentPath = "";
function LocationProbe() {
  currentPath = useLocation().pathname;
  return null;
}

describe("CoordinatorSidebar Cmd+number", () => {
  let container: HTMLDivElement;
  let root: Root;
  const agentPin = (id: string) => `agent-chat:${COMPANY_ID}:${id}`;
  const projectPin = (id: string) => `project:${COMPANY_ID}:${id}`;
  const taskPin = `task:${COMPANY_ID}:${TASK_PINNED_ID}`;

  function keydown(init: KeyboardEventInit) {
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, metaKey: true, ...init });
    act(() => void document.body.dispatchEvent(event));
    return event;
  }
  const pressNumber = (n: number) => keydown({ key: String(n), code: `Digit${n}` });

  /** Every numbered link in the sidebar, in DOM order. */
  const numberedLinks = () =>
    Array.from(container.querySelectorAll("[aria-keyshortcuts]")).map((link) => [
      link.getAttribute("aria-keyshortcuts"),
      link.getAttribute("href"),
    ]);

  function renderSidebar(pins: string[], agents = AGENTS) {
    mockAgents = agents;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    queryClient.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), PROJECTS);
    queryClient.setQueryData(queryKeys.sidebarPreferences.pinnedNavigation(COMPANY_ID, USER_ID), { pins, updatedAt: null });
    root = createRoot(container);
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <MemoryRouter initialEntries={["/PAP/issues"]}>
              <Routes>
                <Route path="/:companyPrefix/*" element={<CoordinatorSidebar />} />
              </Routes>
              <LocationProbe />
            </MemoryRouter>
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
  }

  beforeEach(() => {
    // Pins live in the query cache; render cache writes inside each synchronous act().
    notifyManager.setScheduler((callback) => callback());
    container = document.createElement("div");
    document.body.appendChild(container);
    localStorage.clear();
    resetCoordinatorProjectVisitsForTests();
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    mockPinnedTask = PINNED_TASK;
    localStorage.clear();
    resetCoordinatorProjectVisitsForTests();
    notifyManager.setScheduler(defaultScheduler);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("numbers pinned agents, then pinned projects and tasks, and skips built-in pages and Recents", () => {
    // Pins interleave built-in pages with content, as a person can order them.
    renderSidebar(["/routines", projectPin("alpha"), agentPin("codie"), "/projects", taskPin, agentPin("mayer")]);
    expect(container.querySelector('[role="region"][aria-label="Recents"]')?.textContent).toContain("Investigate and fix failed tests");

    expect(numberedLinks()).toEqual([
      ["Meta+1", "/PAP/chats/codie"],
      ["Meta+2", "/PAP/chats/mayer"],
      ["Meta+3", "/PAP/projects/alpha/issues"],
      ["Meta+4", "/PAP/issues/PAP-101"],
    ]);

    expect(pressNumber(3).defaultPrevented).toBe(true);
    expect(currentPath).toBe("/PAP/projects/alpha/issues");
    pressNumber(4);
    expect(currentPath).toBe("/PAP/issues/PAP-101");
    pressNumber(1);
    expect(currentPath).toBe("/PAP/chats/codie");
    // Nothing is fifth, so the browser keeps the key.
    expect(pressNumber(5).defaultPrevented).toBe(false);
    expect(currentPath).toBe("/PAP/chats/codie");
  });

  it("shows the numbers on every included row while Cmd is held", () => {
    renderSidebar([agentPin("codie"), "/routines", projectPin("beta"), taskPin]);
    const hints = () =>
      Array.from(container.querySelectorAll('[data-slot="sidebar-shortcut-hint"]')).map((hint) => hint.textContent);
    vi.useFakeTimers();
    keydown({ key: "Meta" });
    expect(hints()).toEqual([]);
    act(() => void vi.advanceTimersByTime(SIDEBAR_SHORTCUT_HINT_DELAY_MS));
    expect(hints()).toEqual(["⌘1", "⌘2", "⌘3"]);
    expect(container.querySelector('.design-sidebar-pinned-row a[href="/PAP/routines"] kbd')).toBeNull();
    act(() => void document.body.dispatchEvent(new KeyboardEvent("keyup", { key: "Meta", bubbles: true })));
    expect(hints()).toEqual([]);
  });

  it("lays the number over a task's unread dot instead of beside it", () => {
    mockPinnedTask = { ...PINNED_TASK, isUnreadForMe: true };
    renderSidebar([projectPin("alpha"), taskPin]);
    vi.useFakeTimers();
    keydown({ key: "Meta" });
    act(() => void vi.advanceTimersByTime(SIDEBAR_SHORTCUT_HINT_DELAY_MS));

    const row = container.querySelector('a[href="/PAP/issues/PAP-101"]')!;
    const hints = row.querySelectorAll('[data-slot="sidebar-shortcut-hint"]');
    expect(Array.from(hints, (hint) => hint.textContent)).toEqual(["⌘2"]);
    // Out of flow inside the dot's own box, so neither the dot nor the title moves.
    expect(row.querySelector('[aria-label="Unread"]')?.contains(hints[0]!)).toBe(true);
    expect(hints[0]!.classList.contains("absolute")).toBe(true);
    // A row without a dot keeps its number in the row.
    const readHint = container.querySelector('a[href="/PAP/projects/alpha/issues"] [data-slot="sidebar-shortcut-hint"]');
    expect(readHint?.classList.contains("absolute")).toBe(false);
  });

  it("follows the new order after an unpin", () => {
    renderSidebar([agentPin("codie"), projectPin("alpha"), projectPin("beta")]);
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Unpin Alpha Project"]')!.click());
    expect(numberedLinks()).toEqual([
      ["Meta+1", "/PAP/chats/codie"],
      ["Meta+2", "/PAP/projects/beta/issues"],
    ]);
  });

  it("stops at nine across both sections", () => {
    const agents = Array.from({ length: 8 }, (_, index) => makeAgent(`agent-${index + 1}`));
    renderSidebar([...agents.map((agent) => agentPin(agent.id)), projectPin("alpha"), projectPin("beta")], agents);
    const links = numberedLinks();
    expect(links).toHaveLength(9);
    expect(links[8]).toEqual(["Meta+9", "/PAP/projects/alpha/issues"]);
  });
});
