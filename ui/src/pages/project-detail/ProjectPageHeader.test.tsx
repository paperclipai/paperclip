// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@paperclipai/shared";
import { BreadcrumbBar } from "@/components/BreadcrumbBar";
import { BreadcrumbProvider } from "@/context/BreadcrumbContext";
import { useProjectPageHeader, type ProjectHeaderView } from "./ProjectPageHeader";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";
const PROJECT: Project = {
  id: "project-1",
  companyId: COMPANY_ID,
  urlKey: "paperclip-core",
  goalId: null,
  goalIds: [],
  goals: [],
  name: "Paperclip",
  description: null,
  status: "in_progress",
  leadAgentId: null,
  targetDate: null,
  color: "#2563eb",
  icon: "rocket",
  pauseReason: null,
  pausedAt: null,
  visibility: "open",
  env: null,
  executionWorkspacePolicy: null,
  codebase: {
    workspaceId: null,
    repoUrl: null,
    repoRef: null,
    defaultRef: null,
    repoName: null,
    localFolder: null,
    managedFolder: "/tmp/paperclip-core",
    effectiveLocalFolder: "/tmp/paperclip-core",
    origin: "managed_checkout",
  },
  workspaces: [],
  primaryWorkspace: null,
  archivedAt: null,
  createdAt: new Date("2026-04-01T00:00:00.000Z"),
  updatedAt: new Date("2026-04-01T00:00:00.000Z"),
};

const issuesGetMock = vi.hoisted(() => vi.fn());

vi.mock("@/api/issues", () => ({
  issuesApi: {
    get: issuesGetMock,
  },
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    companies: [{ id: COMPANY_ID, name: "Paperclip", issuePrefix: "PAP", status: "active" }],
    selectedCompany: { id: COMPANY_ID, name: "Paperclip", issuePrefix: "PAP", status: "active" },
    selectedCompanyId: COMPANY_ID,
  }),
  useOptionalCompany: () => ({
    selectedCompanyId: COMPANY_ID,
  }),
}));

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({
    isMobile: false,
    toggleSidebar: vi.fn(),
  }),
}));

vi.mock("@/context/PanelContext", () => ({
  usePanel: () => ({
    panelVisible: false,
    togglePanelVisible: vi.fn(),
  }),
}));

vi.mock("@/components/coordinator/CoordinatorPresentation", () => ({
  useCoordinatorPresentation: () => true,
}));

vi.mock("@/plugins/slots", () => ({
  PluginSlotOutlet: () => null,
  usePluginSlots: () => ({ slots: [] }),
}));

vi.mock("@/plugins/launchers", () => ({
  PluginLauncherOutlet: () => null,
  usePluginLaunchers: () => ({ launchers: [] }),
}));

function HeaderHarness({
  currentView,
  projectChatAvailable = true,
}: {
  currentView: ProjectHeaderView;
  projectChatAvailable?: boolean;
}) {
  const location = useLocation();
  useProjectPageHeader({
    project: PROJECT,
    canonicalProjectRef: PROJECT.urlKey,
    currentView,
    projectChatAvailable,
    documentTitle: currentView === "settings" ? `General — ${PROJECT.name}` : PROJECT.name,
  });

  return <div data-testid="current-path">{location.pathname}</div>;
}

describe("ProjectPageHeader", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    vi.useFakeTimers();
    issuesGetMock.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  function renderAt(path: string, projectChatAvailable = true) {
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter key={`${path}:${projectChatAvailable}`} initialEntries={[path]}>
            <BreadcrumbProvider companyName="Paperclip">
              <BreadcrumbBar />
              <Routes>
                <Route path="/:companyPrefix/projects/:projectId" element={<HeaderHarness currentView="chat" projectChatAvailable={projectChatAvailable} />} />
                <Route path="/:companyPrefix/projects/:projectId/issues" element={<HeaderHarness currentView="chat" projectChatAvailable={projectChatAvailable} />} />
                <Route path="/:companyPrefix/projects/:projectId/issues/:filter" element={<HeaderHarness currentView="tasks" projectChatAvailable={projectChatAvailable} />} />
                <Route path="/:companyPrefix/projects/:projectId/configuration" element={<HeaderHarness currentView="settings" projectChatAvailable={projectChatAvailable} />} />
              </Routes>
            </BreadcrumbProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
  }

  function openKebabMenu() {
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="project-chat-actions-menu"]');
    expect(trigger).not.toBeNull();
    act(() => {
      trigger!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
      trigger!.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0 }));
    });
  }

  it("does not open a task preview popover or fetch an issue when hovering View project tasks", () => {
    renderAt("/PAP/projects/paperclip-core/issues");
    openKebabMenu();

    const tasksLink = document.body.querySelector<HTMLAnchorElement>('[data-testid="project-tasks-link"]');
    expect(tasksLink).not.toBeNull();
    expect(tasksLink?.getAttribute("href")).toBe("/PAP/projects/paperclip-core/issues/all");

    act(() => {
      tasksLink!.dispatchEvent(new MouseEvent("pointerenter", { bubbles: true }));
      tasksLink!.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      tasksLink!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      vi.advanceTimersByTime(500);
    });

    expect(document.body.querySelector("[data-quicklook]")).toBeNull();
    expect(document.body.textContent).not.toContain("Unable to load task preview.");
    expect(issuesGetMock).not.toHaveBeenCalled();
  });

  it("keeps the same single-project heading across chat, tasks, and settings with direct navigation back to chat", () => {
    // 1. Project chat
    renderAt("/PAP/projects/paperclip-core/issues");
    expect(container.querySelector("h1")?.textContent?.trim()).toBe("Paperclip");
    expect(container.querySelector("h1 a")).toBeNull();
    expect(container.querySelector('[data-testid="project-back-to-chat-link"]')).toBeNull();
    expect(container.querySelector('nav[aria-label="breadcrumb"]')).toBeNull();

    // 2. Project tasks
    renderAt("/PAP/projects/paperclip-core/issues/all");
    expect(container.querySelector("h1")?.textContent?.trim()).toBe("Paperclip");
    expect(container.querySelector('nav[aria-label="breadcrumb"]')).toBeNull();
    const tasksTitleLink = container.querySelector<HTMLAnchorElement>("h1 a");
    expect(tasksTitleLink?.getAttribute("href")).toBe("/PAP/projects/paperclip-core");
    const tasksBackToChat = container.querySelector<HTMLAnchorElement>('[data-testid="project-back-to-chat-link"]');
    expect(tasksBackToChat?.getAttribute("href")).toBe("/PAP/projects/paperclip-core");
    expect(tasksBackToChat?.textContent?.trim()).toBe("Back to chat");

    openKebabMenu();
    const tasksMenuItems = [...document.body.querySelectorAll<HTMLAnchorElement>('[role="menu"] [role="menuitem"]')];
    expect(tasksMenuItems.map((item) => item.textContent?.trim())).toEqual([
      "Project chat",
      "Project settings",
    ]);

    // Click Back to chat from tasks
    act(() => {
      tasksBackToChat!.click();
    });
    expect(container.querySelector('[data-testid="current-path"]')?.textContent).toBe("/PAP/projects/paperclip-core");

    // 3. Project settings
    renderAt("/PAP/projects/paperclip-core/configuration");
    expect(container.querySelector("h1")?.textContent?.trim()).toBe("Paperclip");
    expect(container.querySelector('nav[aria-label="breadcrumb"]')).toBeNull();
    const settingsTitleLink = container.querySelector<HTMLAnchorElement>("h1 a");
    expect(settingsTitleLink?.getAttribute("href")).toBe("/PAP/projects/paperclip-core");
    const settingsBackToChat = container.querySelector<HTMLAnchorElement>('[data-testid="project-back-to-chat-link"]');
    expect(settingsBackToChat?.getAttribute("href")).toBe("/PAP/projects/paperclip-core");

    openKebabMenu();
    const settingsMenuItems = [...document.body.querySelectorAll<HTMLAnchorElement>('[role="menu"] [role="menuitem"]')];
    expect(settingsMenuItems.map((item) => item.textContent?.trim())).toEqual([
      "Project chat",
      "View project tasks",
    ]);

    // Click project title in settings header to return to project chat
    act(() => {
      settingsTitleLink!.click();
    });
    expect(container.querySelector('[data-testid="current-path"]')?.textContent).toBe("/PAP/projects/paperclip-core");
  });

  it("omits Back to chat and Project chat menu item when project chat is unavailable", () => {
    renderAt("/PAP/projects/paperclip-core/issues/all", false);
    expect(container.querySelector("h1")?.textContent?.trim()).toBe("Paperclip");
    expect(container.querySelector("h1 a")).toBeNull();
    expect(container.querySelector('[data-testid="project-back-to-chat-link"]')).toBeNull();

    openKebabMenu();
    const items = [...document.body.querySelectorAll<HTMLAnchorElement>('[role="menu"] [role="menuitem"]')];
    expect(items.map((item) => item.textContent?.trim())).toEqual(["Project settings"]);
  });
});
