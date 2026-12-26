// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Project } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Projects } from "./Projects";

const mockProjects = vi.hoisted(() => ({ current: [] as Project[] }));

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
  projectPinKey: (project: { id: string }) => `project:${project.id}`,
  usePinnedNavigation: () => ({
    canPin: true,
    error: null,
    keys: new Set<string>(),
    isPinned: () => false,
    togglePin: vi.fn(),
    pendingKey: null,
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
  Link: ({ to, children, className }: { to: string; children: ReactNode; className?: string }) => (
    <a href={to} className={className}>{children}</a>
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
  });

  afterEach(() => {
    container.remove();
  });

  it("renders project rows without the project status badge", async () => {
    mockProjects.current = [
      makeProject({ id: "p1", name: "Paperclip", urlKey: "paperclip", status: "planned", taskCount: 217 }),
      makeProject({ id: "p2", name: "My private tasks", urlKey: "my-private-tasks", status: "in_progress", visibility: "private", taskCount: 1 }),
      makeProject({ id: "p3", name: "Backlog project", urlKey: "backlog-project", status: "backlog", taskCount: 3 }),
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
    expect(text).toContain("217 tasks");
    expect(text).toContain("My private tasks");
    expect(text).toContain("1 task");
    expect(text).toContain("Backlog project");
    expect(text).toContain("3 tasks");
    expect(text).not.toContain("planned");
    expect(text).not.toContain("in progress");
    expect(text).not.toMatch(/\bbacklog\b/);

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
