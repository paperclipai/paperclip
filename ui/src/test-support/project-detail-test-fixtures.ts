import type { Project, ProjectWorkspace } from "@paperclipai/shared";

export const COMPANY_ID = "company-1";
export const PROJECT_ID = "22222222-2222-4222-8222-222222222222";

export function makeWorkspace(overrides: Partial<ProjectWorkspace> = {}): ProjectWorkspace {
  return {
    id: "workspace-primary",
    companyId: COMPANY_ID,
    projectId: PROJECT_ID,
    name: "platform-core",
    sourceType: "git_repo",
    cwd: null,
    repoUrl: "https://github.com/example/platform-core",
    repoRef: "main",
    defaultRef: "main",
    visibility: "default",
    setupCommand: null,
    cleanupCommand: null,
    remoteProvider: null,
    remoteWorkspaceRef: null,
    sharedWorkspaceKey: null,
    metadata: null,
    runtimeConfig: null,
    isPrimary: true,
    runtimeServices: [],
    createdAt: new Date("2026-04-01T00:00:00.000Z"),
    updatedAt: new Date("2026-04-01T00:00:00.000Z"),
    ...overrides,
  };
}

export function makeProject(overrides: Partial<Project> = {}): Project {
  const primaryWorkspace = makeWorkspace();
  return {
    id: PROJECT_ID,
    companyId: COMPANY_ID,
    urlKey: "platform-core",
    goalId: null,
    goalIds: [],
    goals: [],
    name: "Platform Core",
    description: "Core infrastructure",
    status: "in_progress",
    leadAgentId: null,
    targetDate: null,
    color: "#6366f1",
    icon: "folder",
    env: null,
    pauseReason: null,
    pausedAt: null,
    executionWorkspacePolicy: null,
    codebase: {
      workspaceId: primaryWorkspace.id,
      repoUrl: primaryWorkspace.repoUrl,
      repoRef: "main",
      defaultRef: "main",
      repoName: "platform-core",
      localFolder: null,
      managedFolder: "/tmp/platform-core",
      effectiveLocalFolder: "/tmp/platform-core",
      origin: "managed_checkout",
    },
    workspaces: [primaryWorkspace],
    primaryWorkspace,
    managedByPlugin: null,
    archivedAt: null,
    createdAt: new Date("2026-04-01T00:00:00.000Z"),
    updatedAt: new Date("2026-04-01T00:00:00.000Z"),
    ...overrides,
  };
}
