// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Projects } from "./Projects";

const state = vi.hoisted(() => ({
  selectedCompanyId: "company-1" as string | null,
  listProjects: vi.fn(),
  usePageContentReady: vi.fn(),
  useResourceMemberships: vi.fn(),
  useCoordinatorWorkspaceEnabled: vi.fn(),
}));

vi.mock("@/api/projects", () => ({
  projectsApi: {
    list: state.listProjects,
  },
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: state.selectedCompanyId }),
}));

vi.mock("../context/DialogContext", () => ({
  useDialogActions: () => ({ openNewProject: vi.fn() }),
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("../hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => state.useCoordinatorWorkspaceEnabled(),
}));

vi.mock("../hooks/usePinnedNavigation", () => ({
  projectPinKey: (project: { id: string }) => `project:${project.id}`,
  usePinnedNavigation: () => ({ canPin: false, error: null }),
}));

vi.mock("../hooks/useResourceMemberships", () => ({
  isStarred: () => false,
  resourceMembershipState: () => "joined",
  useResourceMemberships: (companyId: string | null) => state.useResourceMemberships(companyId),
  useResourceMembershipMutation: () => ({ isPending: false, variables: undefined, mutate: vi.fn() }),
}));

vi.mock("../hooks/usePageContentReady", () => ({
  usePageContentReady: (ready: boolean) => state.usePageContentReady(ready),
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, className }: { to: string; children: ReactNode; className?: string }) => (
    <a href={to} className={className}>{children}</a>
  ),
}));

vi.mock("@/components/ProjectsToolbar", () => ({
  ProjectsToolbar: () => <div data-testid="projects-toolbar" />,
}));

vi.mock("@/components/artifacts/v1/ArtifactEmptyGraphic", () => ({
  ArtifactEmptyGraphic: () => <div data-testid="empty-graphic" />,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("Projects page content readiness", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    state.selectedCompanyId = "company-1";
    state.listProjects.mockReset();
    state.usePageContentReady.mockReset();
    state.useResourceMemberships.mockReset().mockReturnValue({
      data: undefined,
      isLoading: true,
      isPending: true,
      isFetching: true,
    });
    state.useCoordinatorWorkspaceEnabled.mockReset().mockReturnValue({
      enabled: false,
      loaded: false,
      userId: null,
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    queryClient.clear();
  });

  it("signals ready as soon as projects settle even while background workspace and membership queries remain pending", async () => {
    const projectsRequest = deferred<Array<{ id: string; name: string; archivedAt: null }>>();
    state.listProjects.mockReturnValue(projectsRequest.promise);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Projects />
        </QueryClientProvider>,
      );
    });

    expect(state.usePageContentReady).toHaveBeenCalled();
    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(false);

    await act(async () => {
      projectsRequest.resolve([{ id: "proj-1", name: "Core Platform", archivedAt: null }]);
      await projectsRequest.promise;
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Core Platform");
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    });
  });

  it("signals ready when the projects query settles in an error state", async () => {
    state.listProjects.mockRejectedValue(new Error("projects unavailable"));

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Projects />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    });
  });

  it("signals ready immediately when no company is selected", async () => {
    state.selectedCompanyId = null;

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Projects />
        </QueryClientProvider>,
      );
    });

    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
  });
});
