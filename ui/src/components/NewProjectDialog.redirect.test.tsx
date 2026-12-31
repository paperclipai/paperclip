// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@paperclipai/shared";
import { ApiError } from "@/api/api-error";
import { agentChatsApi } from "@/api/agentChats";
import { artifactsApi } from "@/api/artifacts";
import { issuesApi } from "@/api/issues";
import { projectsApi } from "@/api/projects";
import { MemoryRouter, Route, Routes, useLocation } from "@/lib/router";
import { queryKeys } from "@/lib/queryKeys";
import { TooltipProvider } from "@/components/ui/tooltip";
import { NewProjectDialog } from "./NewProjectDialog";

const COMPANY_ID = "company-1";

const mockDialog = vi.hoisted(() => ({
  newProjectOpen: true,
  closeNewProject: vi.fn(),
}));

const mockCompany = vi.hoisted(() => ({
  selectedCompanyId: "company-1" as string | null,
  selectedCompany: { id: "company-1", issuePrefix: "PAP", name: "Paperclip" },
}));

vi.mock("@/context/DialogContext", () => ({
  useDialog: () => mockDialog,
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => mockCompany,
}));

vi.mock("@/api/projects", () => ({
  projectsApi: {
    environmentOptions: vi.fn(),
    gitAuthorizationOptions: vi.fn(),
    repositoryOptions: vi.fn(),
    list: vi.fn(),
    listContextPage: vi.fn(),
    uploadDraftContextFile: vi.fn(),
    addContextLinks: vi.fn(),
    create: vi.fn(),
  },
}));
vi.mock("@/api/agentChats", () => ({
  agentChatsApi: {
    list: vi.fn(),
    listPicker: vi.fn(),
  },
}));
vi.mock("@/api/issues", () => ({
  issuesApi: { listCompact: vi.fn() },
}));
vi.mock("@/api/artifacts", () => ({
  artifactsApi: { list: vi.fn(), listPicker: vi.fn() },
}));
vi.mock("@/features/connections/ConnectionSetupFlow", () => ({ ConnectionSetupFlow: () => null }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: "proj-new",
    companyId: COMPANY_ID,
    urlKey: "launch-pad",
    goalId: null,
    goalIds: [],
    goals: [],
    name: "Launch Pad",
    description: null,
    status: "planned",
    leadAgentId: null,
    targetDate: null,
    color: null,
    icon: null,
    env: null,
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
      managedFolder: "/tmp/launch-pad",
      effectiveLocalFolder: "/tmp/launch-pad",
      origin: "managed_checkout",
    },
    workspaces: [],
    primaryWorkspace: null,
    archivedAt: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides,
  };
}

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location-pathname">{location.pathname}</div>;
}

function renderDialog(options: { initialPath?: string; seedList?: Project[] } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (options.seedList) {
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), options.seedList);
  }
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const initialPath = options.initialPath ?? "/PAP/projects";

  return {
    client,
    container,
    async mount() {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <TooltipProvider>
              <MemoryRouter initialEntries={[initialPath]}>
                <Routes>
                  <Route
                    path="/:companyPrefix/*"
                    element={
                      <>
                        <LocationProbe />
                        <NewProjectDialog />
                      </>
                    }
                  />
                </Routes>
              </MemoryRouter>
            </TooltipProvider>
          </QueryClientProvider>,
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    },
    currentPath() {
      return container.querySelector('[data-testid="location-pathname"]')?.textContent ?? "";
    },
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
      client.clear();
    },
  };
}

describe("NewProjectDialog client-side redirect after creation", () => {
  beforeEach(() => {
    mockDialog.newProjectOpen = true;
    mockDialog.closeNewProject.mockReset();
    mockCompany.selectedCompanyId = COMPANY_ID;
    mockCompany.selectedCompany = { id: COMPANY_ID, issuePrefix: "PAP", name: "Paperclip" };

    vi.mocked(projectsApi.environmentOptions).mockResolvedValue({
      groups: [],
      defaultEnvironmentId: null,
      error: null,
    } as never);
    vi.mocked(projectsApi.repositoryOptions).mockResolvedValue({
      repositories: [],
      connectionCount: 0,
      failedConnectionCount: 0,
    });
    vi.mocked(projectsApi.list).mockResolvedValue([]);
    vi.mocked(projectsApi.listContextPage).mockResolvedValue({
      items: [],
      hasMore: false,
      nextOffset: null,
    });
    vi.mocked(projectsApi.addContextLinks).mockResolvedValue([]);
    vi.mocked(agentChatsApi.list).mockResolvedValue([]);
    vi.mocked(agentChatsApi.listPicker).mockResolvedValue({ items: [], hasMore: false });
    vi.mocked(issuesApi.listCompact).mockResolvedValue([]);
    vi.mocked(artifactsApi.list).mockResolvedValue({ artifacts: [], nextCursor: null });
    vi.mocked(artifactsApi.listPicker).mockResolvedValue({ items: [], nextCursor: null });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("navigates client-side to the newly created project and syncs project caches", async () => {
    const existingProject = makeProject({ id: "proj-existing", name: "Existing", urlKey: "existing" });
    const createdProject = makeProject({ id: "proj-new", name: "Launch Pad", urlKey: "launch-pad" });
    vi.mocked(projectsApi.create).mockResolvedValue(createdProject);
    vi.mocked(projectsApi.list).mockResolvedValue([existingProject, createdProject]);

    const harness = renderDialog({
      initialPath: "/PAP/projects",
      seedList: [existingProject],
    });
    try {
      await harness.mount();
      expect(harness.currentPath()).toBe("/PAP/projects");

      const nameInput = document.querySelector<HTMLInputElement>('input[aria-label="Project name"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(nameInput, "Launch Pad");
        nameInput.dispatchEvent(new Event("input", { bubbles: true }));
      });

      const submitBtn = [...document.querySelectorAll("button")].find(
        (btn) => btn.textContent === "Create project",
      )!;
      await act(async () => {
        submitBtn.click();
      });

      expect(projectsApi.create).toHaveBeenCalledTimes(1);
      expect(harness.currentPath()).toBe("/PAP/projects/launch-pad");
      expect(mockDialog.closeNewProject).toHaveBeenCalledOnce();

      // Detail cache is immediately seeded for both slug and id lookups
      expect(
        harness.client.getQueryData([...queryKeys.projects.detail("launch-pad"), COMPANY_ID]),
      ).toEqual(createdProject);
      expect(
        harness.client.getQueryData([...queryKeys.projects.detail("proj-new"), COMPANY_ID]),
      ).toEqual(createdProject);

      // Cached company projects list immediately includes the created project without duplicates
      const cachedList = harness.client.getQueryData<Project[]>(
        queryKeys.projects.list(COMPANY_ID, { includeArchived: true }),
      );
      expect(cachedList?.map((p) => p.id)).toEqual(["proj-existing", "proj-new"]);
    } finally {
      await harness.unmount();
    }
  });

  it("does not navigate or close the dialog when project creation fails", async () => {
    const existingProject = makeProject({ id: "proj-existing", name: "Existing", urlKey: "existing" });
    vi.mocked(projectsApi.create).mockRejectedValue(new ApiError("Validation failed", 422, null));

    const harness = renderDialog({
      initialPath: "/PAP/projects",
      seedList: [existingProject],
    });
    try {
      await harness.mount();

      const nameInput = document.querySelector<HTMLInputElement>('input[aria-label="Project name"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(nameInput, "Broken Project");
        nameInput.dispatchEvent(new Event("input", { bubbles: true }));
      });

      const submitBtn = [...document.querySelectorAll("button")].find(
        (btn) => btn.textContent === "Create project",
      )!;
      await act(async () => {
        submitBtn.click();
      });

      expect(harness.currentPath()).toBe("/PAP/projects");
      expect(mockDialog.closeNewProject).not.toHaveBeenCalled();
      const cachedList = harness.client.getQueryData<Project[]>(
        queryKeys.projects.list(COMPANY_ID, { includeArchived: true }),
      );
      expect(cachedList?.map((p) => p.id)).toEqual(["proj-existing"]);
    } finally {
      await harness.unmount();
    }
  });

  it("seeds detail cache and navigates even when the company projects list cache is not populated yet", async () => {
    const createdProject = makeProject({ id: "proj-cold", name: "Cold Start", urlKey: "cold-start" });
    vi.mocked(projectsApi.create).mockResolvedValue(createdProject);
    // Keep list fetch pending so the list cache starts empty
    vi.mocked(projectsApi.list).mockReturnValue(new Promise(() => {}));

    const harness = renderDialog({
      initialPath: "/PAP/dashboard",
    });
    try {
      await harness.mount();

      const nameInput = document.querySelector<HTMLInputElement>('input[aria-label="Project name"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(nameInput, "Cold Start");
        nameInput.dispatchEvent(new Event("input", { bubbles: true }));
      });

      const submitBtn = [...document.querySelectorAll("button")].find(
        (btn) => btn.textContent === "Create project",
      )!;
      await act(async () => {
        submitBtn.click();
      });

      expect(harness.currentPath()).toBe("/PAP/projects/cold-start");
      expect(
        harness.client.getQueryData([...queryKeys.projects.detail("cold-start"), COMPANY_ID]),
      ).toEqual(createdProject);
      expect(
        harness.client.getQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true })),
      ).toBeUndefined();
    } finally {
      await harness.unmount();
    }
  });
});
