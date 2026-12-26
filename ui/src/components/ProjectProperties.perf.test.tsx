// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Project } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getCurrentBoardAccess: vi.fn(),
  listMembers: vi.fn(),
  getExperimental: vi.fn(),
  listSecrets: vi.fn(),
  listUserSecretDefinitions: vi.fn(),
  environmentOptions: vi.fn(),
  apiGet: vi.fn(),
}));

vi.mock("@/api/auth", () => ({
  authApi: { getSession: apiMocks.getSession },
}));

vi.mock("@/api/access", () => ({
  accessApi: {
    getCurrentBoardAccess: apiMocks.getCurrentBoardAccess,
    listMembers: apiMocks.listMembers,
  },
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: { getExperimental: apiMocks.getExperimental },
}));

vi.mock("@/api/secrets", () => ({
  secretsApi: {
    list: apiMocks.listSecrets,
    listUserSecretDefinitions: apiMocks.listUserSecretDefinitions,
    create: vi.fn(),
    rotate: vi.fn(),
  },
}));

vi.mock("@/api/projects", () => ({
  projectsApi: {
    environmentOptions: apiMocks.environmentOptions,
  },
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1" }),
}));

vi.mock("@/hooks/useWorkspaceIsolationControls", () => ({
  useWorkspaceIsolationControls: () => ({ visible: false }),
}));

vi.mock("@/lib/router", () => ({
  Link: ({ children }: { children?: unknown }) => children ?? null,
}));

vi.mock("./ProjectGitAuthorization", () => ({
  ProjectGitAuthorization: () => null,
}));

vi.mock("./ProjectRepositories", () => ({
  ProjectRepositories: () => null,
}));

vi.mock("./ProjectContextSection", () => ({
  ProjectContextSection: () => null,
}));

vi.mock("./ProjectAccessMembers", () => ({
  ProjectAccessMembers: () => null,
}));

vi.mock("./environment-variables-editor", () => ({
  EnvironmentVariablesEditor: () => null,
}));

vi.mock("./PathInstructionsModal", () => ({
  ChoosePathButton: () => null,
}));

import { ProjectProperties } from "./ProjectProperties";
import { TooltipProvider } from "@/components/ui/tooltip";
import { queryKeys } from "@/lib/queryKeys";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function makeProject(): Project {
  return {
    id: "project-1",
    companyId: "company-1",
    urlKey: "proj-1",
    goalId: null,
    goalIds: [],
    goals: [],
    name: "Perf Project",
    description: null,
    status: "in_progress",
    leadAgentId: null,
    targetDate: null,
    color: null,
    env: null,
    visibility: "company",
    decisionOwnerUserId: null,
    decisionOwnerAgentId: null,
    executionWorkspacePolicy: {
      enabled: true,
      storageProviderPluginId: "plugin-1",
    },
    workspaceProvider: {
      pluginId: "plugin-1",
      requiresGitAuthorization: false,
      providers: [{ id: "plugin-1", displayName: "Provider", pluginKey: "prov", requiresGitAuthorization: false }],
      effectivePolicy: {
        enabled: true,
        storageProviderPluginId: "plugin-1",
      },
    },
    codebase: {
      workspaceId: null,
      repoUrl: null,
      repoRef: null,
      defaultRef: null,
      repoName: null,
      localFolder: null,
      managedFolder: "/tmp/proj",
      effectiveLocalFolder: "/tmp/proj",
      origin: "managed_checkout",
    },
    workspaces: [],
    primaryWorkspace: null,
    archivedAt: null,
    createdAt: new Date("2025-01-01T00:00:00.000Z"),
    updatedAt: new Date("2025-01-01T00:00:00.000Z"),
  } as unknown as Project;
}

describe("ProjectProperties secondary query hygiene", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    apiMocks.getSession.mockResolvedValue({ user: { id: "user-1" }, session: { userId: "user-1" } });
    apiMocks.getCurrentBoardAccess.mockResolvedValue({ source: "local_implicit", isInstanceAdmin: true, memberships: [] });
    apiMocks.getExperimental.mockResolvedValue({ enableIsolatedWorkspaces: false });
    apiMocks.listSecrets.mockResolvedValue([]);
    apiMocks.listUserSecretDefinitions.mockResolvedValue([]);
    apiMocks.listMembers.mockResolvedValue({ members: [] });
    apiMocks.environmentOptions.mockResolvedValue({ groups: [], defaultEnvironmentId: null, error: null });
  });

  afterEach(() => {
    container.remove();
    vi.clearAllMocks();
  });

  it("passes AbortSignal and sets staleTime: 60_000 and refetchOnWindowFocus: false on secondary read queries", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <ProjectProperties project={makeProject()} onUpdate={vi.fn()} />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(apiMocks.listSecrets).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(apiMocks.environmentOptions).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    const secondaryKeys = [
      queryKeys.secrets.list("company-1"),
      queryKeys.secrets.userDefinitions("company-1"),
      queryKeys.access.companyMembers("company-1"),
      queryKeys.projects.environments("company-1"),
    ];

    for (const key of secondaryKeys) {
      const query = queryClient.getQueryCache().find({ queryKey: key });
      expect(query, `expected query for ${JSON.stringify(key)}`).toBeDefined();
      const observerOptions = query?.observers[0]?.options;
      expect(observerOptions?.staleTime).toBe(60_000);
      expect(observerOptions?.refetchOnWindowFocus).toBe(false);
    }

    await act(async () => {
      root.unmount();
    });
  });

  it("projectsApi.environmentOptions forwards RequestOptions (signal) to api.get", async () => {
    vi.resetModules();
    const getSpy = vi.fn().mockResolvedValue({ groups: [], defaultEnvironmentId: null, error: null });
    vi.doMock("@/api/client", () => ({
      api: { get: getSpy },
    }));
    vi.doUnmock("@/api/projects");
    const { projectsApi: realProjectsApi } = await import("@/api/projects");
    const controller = new AbortController();

    await realProjectsApi.environmentOptions("company-1", { signal: controller.signal });
    expect(getSpy).toHaveBeenCalledWith("/companies/company-1/project-environments", {
      signal: controller.signal,
    });
  });
});
