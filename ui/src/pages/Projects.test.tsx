// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Project } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Projects } from "./Projects";

const mockProjects = vi.hoisted(() => ({ current: [] as Project[] }));
const mockPinnedKeys = vi.hoisted(() => ({ current: new Set<string>() }));
const mockTogglePin = vi.hoisted(() => vi.fn());
const mockProjectPinKey = vi.hoisted(() => vi.fn((project: { id: string }) => `project:${project.id}`));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", name: "Paperclip", issuePrefix: "PAP" },
  }),
}));

vi.mock("@/context/DialogContext", () => ({
  useDialogActions: () => ({ openNewProject: vi.fn() }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ enabled: true, loaded: true, userId: "user-1" }),
}));

vi.mock("@/hooks/usePinnedNavigation", () => ({
  projectPinKey: mockProjectPinKey,
  usePinnedNavigation: () => ({
    canPin: true,
    error: null,
    keys: mockPinnedKeys.current,
    toggle: mockTogglePin,
  }),
}));

vi.mock("@/hooks/useResourceMemberships", () => ({
  isStarred: () => false,
  resourceMembershipState: () => "joined",
  useResourceMembershipMutation: () => ({ isPending: false, variables: undefined, mutate: vi.fn() }),
  useResourceMemberships: () => ({ data: undefined }),
}));

vi.mock("@/lib/company-projects-query", () => ({
  companyProjectsQuery: () => ({
    queryKey: ["projects", "company-1"],
    queryFn: async () => mockProjects.current,
  }),
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, ...props }: { to: string; children: ReactNode } & Record<string, unknown>) => (
    <a href={to} {...props}>{children}</a>
  ),
}));

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function makeProject(overrides: Partial<Project>): Project {
  const now = new Date("2026-12-14T00:00:00.000Z");
  return {
    id: "project-1",
    companyId: "company-1",
    urlKey: "paperclip",
    goalId: null,
    goalIds: [],
    goals: [],
    name: "Paperclip",
    description: null,
    status: "planned",
    leadAgentId: null,
    targetDate: null,
    color: null,
    icon: null,
    env: null,
    visibility: "open",
    pauseReason: null,
    pausedAt: null,
    executionWorkspacePolicy: null,
    codebase: {
      workspaceId: null,
      repoUrl: null,
      repoRef: null,
      defaultRef: null,
      repoName: null,
      localFolder: null,
      managedFolder: "/tmp/project",
      effectiveLocalFolder: "/tmp/project",
      origin: "managed_checkout",
    },
    workspaces: [],
    primaryWorkspace: null,
    archivedAt: null,
    taskCount: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("Projects", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    mockProjects.current = [];
    mockPinnedKeys.current = new Set();
    mockTogglePin.mockReset();
    mockProjectPinKey.mockClear();
  });

  afterEach(() => {
    container.remove();
  });

  it("renders two-column borderless cards without subtext, task counts, or project counts", async () => {
    mockProjects.current = [
      makeProject({
        id: "p1",
        name: "Paperclip",
        urlKey: "paperclip",
        description: "Control plane core",
        status: "planned",
        taskCount: 217,
      }),
      makeProject({
        id: "p2",
        name: "My private tasks",
        urlKey: "my-private-tasks",
        description: "Personal notes",
        status: "in_progress",
        visibility: "private",
        taskCount: 1,
      }),
      makeProject({
        id: "p3",
        name: "Backlog project",
        urlKey: "backlog-project",
        description: "Future ideas",
        status: "backlog",
        taskCount: 3,
      }),
    ];

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(["projects", "company-1"], mockProjects.current);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Projects />
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      await Promise.resolve();
    });

    const text = container.textContent ?? "";
    expect(text).toContain("Paperclip");
    expect(text).toContain("My private tasks");
    expect(text).toContain("Backlog project");
    // No subtext
    expect(text).not.toContain("Control plane core");
    expect(text).not.toContain("Personal notes");
    expect(text).not.toContain("Future ideas");
    // No task counts or project counts
    expect(text).not.toContain("217 tasks");
    expect(text).not.toContain("1 task");
    expect(text).not.toContain("3 tasks");
    expect(text).not.toContain("3 projects");
    // No status badges
    expect(text).not.toContain("planned");
    expect(text).not.toContain("in progress");
    expect(text).not.toMatch(/\bbacklog\b/);
    // Two-column card grid without outer bordered Card
    expect(container.querySelector('[data-slot="card"]')).toBeNull();
    const list = container.querySelector('[role="list"]');
    expect(list?.className).toContain("sm:grid-cols-2");
    // Pin buttons hidden until hover, but remain visible and tappable on coarse pointers
    const pinButton = container.querySelector('button[aria-label="Pin Paperclip"]');
    expect(pinButton).not.toBeNull();
    expect(pinButton?.className).toContain("opacity-0");
    expect(pinButton?.className).toContain("group-hover:opacity-100");
    expect(pinButton?.className).toContain("pointer-coarse:opacity-100");
    expect(pinButton?.className).not.toContain("pointer-events-none");
    // Kebab menu button present for each project
    expect(container.querySelector('button[aria-label="Project actions for Paperclip"]')).not.toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it("groups personally pinned projects into a Pinned section", async () => {
    mockProjects.current = [
      makeProject({ id: "p1", name: "Paperclip", urlKey: "paperclip" }),
      makeProject({ id: "p2", name: "Design System", urlKey: "design-system" }),
    ];
    mockPinnedKeys.current = new Set(["project:p1"]);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(["projects", "company-1"], mockProjects.current);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Projects />
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      await Promise.resolve();
    });

    const sections = Array.from(container.querySelectorAll("section"));
    expect(sections.map((section) => section.querySelector("h2")?.textContent)).toEqual([
      "Pinned",
      "My Projects",
    ]);
    expect(sections[0]?.textContent).toContain("Paperclip");
    expect(sections[0]?.textContent).not.toContain("Design System");
    expect(sections[1]?.textContent).toContain("Design System");
    expect(sections[1]?.textContent).not.toContain("Paperclip");

    await act(async () => {
      root.unmount();
    });
  });

  it("opens the kebab menu with Settings as the only option", async () => {
    mockProjects.current = [
      makeProject({ id: "p1", name: "Paperclip", urlKey: "paperclip" }),
    ];

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(["projects", "company-1"], mockProjects.current);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Projects />
        </QueryClientProvider>,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Project actions for Paperclip"]');
    expect(trigger).not.toBeNull();

    await act(async () => {
      trigger!.focus();
      trigger!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    await act(async () => {
      await Promise.resolve();
    });

    const menuItems = Array.from(document.body.querySelectorAll('[data-slot="dropdown-menu-item"]'));
    expect(menuItems).toHaveLength(1);
    expect(menuItems[0]?.textContent).toContain("Settings");
    expect(menuItems[0]?.getAttribute("href")).toBe("/projects/paperclip/configuration");

    await act(async () => {
      root.unmount();
    });
  });

  it("preserves keyboard focus on the pin button when moving a card between Pinned and My Projects", async () => {
    mockProjects.current = [
      makeProject({ id: "p1", name: "Paperclip", urlKey: "paperclip" }),
      makeProject({ id: "p2", name: "Design System", urlKey: "design-system" }),
    ];

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(["projects", "company-1"], mockProjects.current);
    const root = createRoot(container);

    const renderPage = async () => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <Projects />
          </QueryClientProvider>,
        );
      });
    };

    mockTogglePin.mockImplementation((pinKey: string) => {
      const next = new Set(mockPinnedKeys.current);
      if (next.has(pinKey)) next.delete(pinKey);
      else next.add(pinKey);
      mockPinnedKeys.current = next;
    });

    await renderPage();

    const pinButton = container.querySelector<HTMLButtonElement>('button[aria-label="Pin Paperclip"]');
    expect(pinButton).not.toBeNull();
    pinButton!.focus();
    expect(document.activeElement).toBe(pinButton);

    // Pin: moves Paperclip into Pinned section and keeps focus on its pin button
    await act(async () => {
      pinButton!.click();
    });
    await renderPage();

    const unpinButton = container.querySelector<HTMLButtonElement>('button[aria-label="Unpin Paperclip"]');
    expect(unpinButton).not.toBeNull();
    expect(document.activeElement).toBe(unpinButton);

    // Unpin: moves Paperclip back into My Projects and keeps focus on its pin button
    await act(async () => {
      unpinButton!.click();
    });
    await renderPage();

    const restoredPinButton = container.querySelector<HTMLButtonElement>('button[aria-label="Pin Paperclip"]');
    expect(restoredPinButton).not.toBeNull();
    expect(document.activeElement).toBe(restoredPinButton);

    await act(async () => {
      root.unmount();
    });
  });

  it("bounds projectPinKey work linearly across hundreds of projects with pins enabled", async () => {
    const totalProjects = 300;
    const pinnedCount = 50;
    mockProjects.current = Array.from({ length: totalProjects }, (_, index) =>
      makeProject({
        id: `p-${index}`,
        name: `Project ${String(index).padStart(3, "0")}`,
        urlKey: `project-${index}`,
      }),
    );
    mockPinnedKeys.current = new Set(
      Array.from({ length: pinnedCount }, (_, index) => `project:p-${index}`),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(["projects", "company-1"], mockProjects.current);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Projects />
        </QueryClientProvider>,
      );
    });

    const sections = Array.from(container.querySelectorAll("section"));
    expect(sections.map((section) => section.querySelector("h2")?.textContent)).toEqual([
      "Pinned",
      "My Projects",
    ]);
    expect(sections[0]?.querySelectorAll('[role="listitem"]')).toHaveLength(pinnedCount);
    expect(sections[1]?.querySelectorAll('[role="listitem"]')).toHaveLength(totalProjects - pinnedCount);
    expect(mockProjectPinKey.mock.calls.length).toBeLessThanOrEqual(totalProjects);

    await act(async () => {
      root.unmount();
    });
  });

  it("renders borderless search and sort icon controls that filter and sort projects when clicked", async () => {
    mockProjects.current = [
      makeProject({ id: "p1", name: "Alpha", urlKey: "alpha", taskCount: 5 }),
      makeProject({ id: "p2", name: "Beta", urlKey: "beta", taskCount: 2 }),
    ];

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(["projects", "company-1"], mockProjects.current);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Projects />
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      await Promise.resolve();
    });

    const searchWrapper = container.querySelector<HTMLDivElement>("[data-toolbar-search]");
    const searchTrigger = container.querySelector<HTMLButtonElement>("[data-toolbar-search-trigger]");
    const sortTrigger = container.querySelector<HTMLButtonElement>("[data-toolbar-sort-trigger]");

    expect(searchWrapper?.getAttribute("data-toolbar-search-expandable")).toBe("true");
    expect(searchWrapper?.getAttribute("data-expanded")).toBe("false");
    expect(searchTrigger?.hasAttribute("data-toolbar-icon-bare")).toBe(true);
    expect(sortTrigger?.hasAttribute("data-toolbar-icon-bare")).toBe(true);
    expect(sortTrigger?.textContent?.trim()).toBe("");

    // Clicking sort opens the dropdown and toggles Name descending.
    await act(async () => {
      sortTrigger?.click();
      await Promise.resolve();
    });
    const nameOption = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Sort projects"] button'))
      .find((btn) => btn.textContent?.includes("Name"));
    expect(nameOption).toBeDefined();
    await act(async () => {
      nameOption?.click();
    });
    const linksAfterSort = Array.from(container.querySelectorAll<HTMLAnchorElement>("a")).map((a) => a.textContent ?? "");
    expect(linksAfterSort[0]).toContain("Beta");
    expect(linksAfterSort[1]).toContain("Alpha");

    // Clicking search expands and focuses the input.
    await act(async () => {
      searchTrigger?.click();
      await Promise.resolve();
    });
    expect(searchWrapper?.getAttribute("data-expanded")).toBe("true");

    await act(async () => {
      root.unmount();
    });
  });
});
