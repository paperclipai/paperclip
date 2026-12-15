import { describe, expect, it } from "vitest";
import type { ExecutionWorkspace, Issue, Project, ProjectWorkspace, WorkspaceRuntimeService } from "@paperclipai/shared";
import {
  buildProjectWorkspaceSummaries,
  resolveProjectWorkspacesTabRoute,
  selectProjectTabExecutionWorkspaceIds,
} from "./project-workspaces-tab";

function createProjectWorkspace(overrides: Partial<ProjectWorkspace>): ProjectWorkspace {
  return {
    id: overrides.id ?? "workspace-default",
    companyId: overrides.companyId ?? "company-1",
    projectId: overrides.projectId ?? "project-1",
    name: overrides.name ?? "paperclip",
    sourceType: overrides.sourceType ?? "local_path",
    cwd: overrides.cwd ?? "/repo",
    repoUrl: overrides.repoUrl ?? null,
    repoRef: overrides.repoRef ?? null,
    defaultRef: overrides.defaultRef ?? null,
    visibility: overrides.visibility ?? "default",
    setupCommand: overrides.setupCommand ?? null,
    cleanupCommand: overrides.cleanupCommand ?? null,
    remoteProvider: overrides.remoteProvider ?? null,
    remoteWorkspaceRef: overrides.remoteWorkspaceRef ?? null,
    sharedWorkspaceKey: overrides.sharedWorkspaceKey ?? null,
    metadata: overrides.metadata ?? null,
    runtimeConfig: overrides.runtimeConfig ?? null,
    isPrimary: overrides.isPrimary ?? false,
    runtimeServices: overrides.runtimeServices ?? [],
    createdAt: overrides.createdAt ?? new Date("2026-03-20T00:00:00Z"),
    updatedAt: overrides.updatedAt ?? new Date("2026-03-20T00:00:00Z"),
  };
}

function createIssue(overrides: Partial<Issue>): Issue {
  return {
    id: overrides.id ?? "issue-1",
    companyId: overrides.companyId ?? "company-1",
    projectId: overrides.projectId ?? "project-1",
    projectWorkspaceId: overrides.projectWorkspaceId ?? null,
    goalId: overrides.goalId ?? null,
    parentId: overrides.parentId ?? null,
    title: overrides.title ?? "Issue",
    description: overrides.description ?? null,
    status: overrides.status ?? "todo",
    priority: overrides.priority ?? "medium",
    assigneeAgentId: overrides.assigneeAgentId ?? null,
    assigneeUserId: overrides.assigneeUserId ?? null,
    checkoutRunId: overrides.checkoutRunId ?? null,
    executionRunId: overrides.executionRunId ?? null,
    executionAgentNameKey: overrides.executionAgentNameKey ?? null,
    executionLockedAt: overrides.executionLockedAt ?? null,
    createdByAgentId: overrides.createdByAgentId ?? null,
    createdByUserId: overrides.createdByUserId ?? null,
    issueNumber: overrides.issueNumber ?? null,
    identifier: overrides.identifier ?? null,
    requestDepth: overrides.requestDepth ?? 0,
    billingCode: overrides.billingCode ?? null,
    assigneeAdapterOverrides: overrides.assigneeAdapterOverrides ?? null,
    executionWorkspaceId: overrides.executionWorkspaceId ?? null,
    executionWorkspacePreference: overrides.executionWorkspacePreference ?? null,
    executionWorkspaceSettings: overrides.executionWorkspaceSettings ?? null,
    startedAt: overrides.startedAt ?? null,
    completedAt: overrides.completedAt ?? null,
    cancelledAt: overrides.cancelledAt ?? null,
    hiddenAt: overrides.hiddenAt ?? null,
    createdAt: overrides.createdAt ?? new Date("2026-03-20T00:00:00Z"),
    updatedAt: overrides.updatedAt ?? new Date("2026-03-20T00:00:00Z"),
  } as Issue;
}

function createExecutionWorkspace(overrides: Partial<ExecutionWorkspace>): ExecutionWorkspace {
  return {
    id: overrides.id ?? "exec-1",
    companyId: overrides.companyId ?? "company-1",
    projectId: overrides.projectId ?? "project-1",
    projectWorkspaceId: overrides.projectWorkspaceId ?? "workspace-default",
    sourceIssueId: overrides.sourceIssueId ?? null,
    mode: overrides.mode ?? "isolated_workspace",
    strategyType: overrides.strategyType ?? "git_worktree",
    name: overrides.name ?? "PAP-893",
    status: overrides.status ?? "active",
    deliveryState: overrides.deliveryState ?? "unknown",
    cwd: overrides.cwd ?? "/repo/.worktrees/PAP-893",
    repoUrl: overrides.repoUrl ?? null,
    baseRef: overrides.baseRef ?? "public-gh/master",
    branchName: overrides.branchName ?? "PAP-893-workspaces-tab",
    providerType: overrides.providerType ?? "git_worktree",
    providerRef: overrides.providerRef ?? null,
    derivedFromExecutionWorkspaceId: overrides.derivedFromExecutionWorkspaceId ?? null,
    lastUsedAt: overrides.lastUsedAt ?? new Date("2026-03-26T10:00:00Z"),
    openedAt: overrides.openedAt ?? new Date("2026-03-26T09:00:00Z"),
    closedAt: overrides.closedAt ?? null,
    cleanupEligibleAt: overrides.cleanupEligibleAt ?? null,
    cleanupReason: overrides.cleanupReason ?? null,
    config: overrides.config ?? null,
    metadata: overrides.metadata ?? null,
    runtimeServices: overrides.runtimeServices ?? [],
    createdAt: overrides.createdAt ?? new Date("2026-03-26T09:00:00Z"),
    updatedAt: overrides.updatedAt ?? new Date("2026-03-26T09:30:00Z"),
  };
}

function createRuntimeService(overrides: Partial<WorkspaceRuntimeService> = {}): WorkspaceRuntimeService {
  return {
    id: overrides.id ?? "service-1",
    companyId: overrides.companyId ?? "company-1",
    projectId: overrides.projectId ?? "project-1",
    projectWorkspaceId: overrides.projectWorkspaceId ?? null,
    executionWorkspaceId: overrides.executionWorkspaceId ?? null,
    issueId: overrides.issueId ?? null,
    scopeType: overrides.scopeType ?? "execution_workspace",
    scopeId: overrides.scopeId ?? null,
    serviceName: overrides.serviceName ?? "preview",
    status: overrides.status ?? "running",
    lifecycle: overrides.lifecycle ?? "ephemeral",
    reuseKey: overrides.reuseKey ?? null,
    command: overrides.command ?? null,
    cwd: overrides.cwd ?? null,
    port: overrides.port ?? 3100,
    url: overrides.url ?? "http://127.0.0.1:3100",
    provider: overrides.provider ?? "local_process",
    providerRef: overrides.providerRef ?? null,
    ownerAgentId: overrides.ownerAgentId ?? null,
    startedByRunId: overrides.startedByRunId ?? null,
    lastUsedAt: overrides.lastUsedAt ?? new Date("2026-03-26T10:00:00Z"),
    startedAt: overrides.startedAt ?? new Date("2026-03-26T09:00:00Z"),
    stoppedAt: overrides.stoppedAt ?? null,
    stopPolicy: overrides.stopPolicy ?? null,
    healthStatus: overrides.healthStatus ?? "healthy",
    configIndex: overrides.configIndex ?? null,
    createdAt: overrides.createdAt ?? new Date("2026-03-26T09:00:00Z"),
    updatedAt: overrides.updatedAt ?? new Date("2026-03-26T09:30:00Z"),
  };
}

describe("buildProjectWorkspaceSummaries", () => {
  const primaryWorkspace = createProjectWorkspace({
    id: "workspace-default",
    isPrimary: true,
    name: "paperclip",
  });
  const featureWorkspace = createProjectWorkspace({
    id: "workspace-feature",
    name: "feature-checkout",
    repoRef: "feature/workspaces",
    updatedAt: new Date("2026-03-25T09:00:00Z"),
  });
  const project = {
    workspaces: [primaryWorkspace, featureWorkspace],
    primaryWorkspace,
  } satisfies Pick<Project, "workspaces" | "primaryWorkspace">;

  it("groups isolated execution workspace issues ahead of shared non-primary workspace issues", () => {
    const summaries = buildProjectWorkspaceSummaries({
      project,
      issues: [
        createIssue({
          id: "issue-primary",
          projectWorkspaceId: primaryWorkspace.id,
          updatedAt: new Date("2026-03-26T08:00:00Z"),
        }),
        createIssue({
          id: "issue-feature-older",
          projectWorkspaceId: featureWorkspace.id,
          identifier: "PAP-800",
          updatedAt: new Date("2026-03-25T10:00:00Z"),
        }),
        createIssue({
          id: "issue-feature-newer",
          projectWorkspaceId: featureWorkspace.id,
          identifier: "PAP-801",
          updatedAt: new Date("2026-03-25T11:00:00Z"),
        }),
        createIssue({
          id: "issue-exec",
          projectWorkspaceId: primaryWorkspace.id,
          executionWorkspaceId: "exec-1",
          identifier: "PAP-893",
          updatedAt: new Date("2026-03-26T11:00:00Z"),
        }),
      ],
      executionWorkspaces: [
        createExecutionWorkspace({
          id: "exec-1",
          name: "PAP-893",
          branchName: "PAP-893-workspaces-tab",
          lastUsedAt: new Date("2026-03-26T10:30:00Z"),
        }),
      ],
    });

    expect(summaries).toHaveLength(3);
    expect(summaries[0]).toMatchObject({
      key: "execution:exec-1",
      kind: "execution_workspace",
      workspaceName: "PAP-893",
      branchName: "PAP-893-workspaces-tab",
      executionWorkspaceId: "exec-1",
    });
    expect(summaries[0]?.issues.map((issue) => issue.id)).toEqual(["issue-exec"]);

    expect(summaries[1]).toMatchObject({
      key: "project:workspace-feature",
      kind: "project_workspace",
      workspaceName: "feature-checkout",
      branchName: "feature/workspaces",
      projectWorkspaceId: "workspace-feature",
    });
    expect(summaries[1]?.issues.map((issue) => issue.id)).toEqual([
      "issue-feature-newer",
      "issue-feature-older",
    ]);
    expect(summaries[2]?.key).toBe("project:workspace-default");
  });

  it("does not duplicate non-primary workspace issues when an execution workspace owns them", () => {
    const summaries = buildProjectWorkspaceSummaries({
      project,
      issues: [
        createIssue({
          id: "issue-exec-derived",
          projectWorkspaceId: featureWorkspace.id,
          executionWorkspaceId: "exec-2",
          updatedAt: new Date("2026-03-26T12:00:00Z"),
        }),
      ],
      executionWorkspaces: [
        createExecutionWorkspace({
          id: "exec-2",
          projectWorkspaceId: featureWorkspace.id,
          name: "feature-branch run",
        }),
      ],
    });

    expect(summaries).toHaveLength(2);
    expect(summaries[0]?.key).toBe("execution:exec-2");
    expect(summaries[1]?.key).toBe("project:workspace-default");
  });

  it("excludes issues that only use the default shared workspace", () => {
    const summaries = buildProjectWorkspaceSummaries({
      project,
      issues: [
        createIssue({
          id: "issue-default-shared",
          projectWorkspaceId: primaryWorkspace.id,
          executionWorkspaceId: "exec-shared-default",
          updatedAt: new Date("2026-03-26T12:00:00Z"),
        }),
      ],
      executionWorkspaces: [
        createExecutionWorkspace({
          id: "exec-shared-default",
          mode: "shared_workspace",
          strategyType: "project_primary",
          projectWorkspaceId: primaryWorkspace.id,
          branchName: null,
          baseRef: null,
          providerType: "local_fs",
        }),
      ],
    });

    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.key).toBe("project:workspace-default");
  });

  it("surfaces active non-shared execution workspaces with zero linked issues while excluding archived and shared workspaces", () => {
    const summaries = buildProjectWorkspaceSummaries({
      project: { workspaces: [], primaryWorkspace: null },
      issues: [],
      executionWorkspaces: [
        createExecutionWorkspace({
          id: "exec-orphaned",
          mode: "isolated_workspace",
          status: "active",
          name: "orphaned-worktree",
          sourceIssueId: "issue-recovered",
        }),
        createExecutionWorkspace({
          id: "exec-archived",
          mode: "isolated_workspace",
          status: "archived",
          name: "archived-worktree",
        }),
        {
          ...createExecutionWorkspace({
            id: "exec-shared-null",
            mode: "shared_workspace",
            status: "active",
            name: "shared-default",
          }),
          projectWorkspaceId: null,
        },
      ],
    });

    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({
      key: "execution:exec-orphaned",
      kind: "execution_workspace",
      workspaceName: "orphaned-worktree",
      linkedIssueCount: 0,
      issues: [],
    });
  });

  it("excludes default shared execution workspaces when projectWorkspaceId falls back to the linked issue", () => {
    const summaries = buildProjectWorkspaceSummaries({
      project,
      issues: [
        createIssue({
          id: "issue-shared-fallback",
          projectWorkspaceId: primaryWorkspace.id,
          executionWorkspaceId: "exec-shared-fallback",
        }),
      ],
      executionWorkspaces: [
        {
          ...createExecutionWorkspace({
            id: "exec-shared-fallback",
            mode: "shared_workspace",
            status: "active",
            name: "shared-fallback",
          }),
          projectWorkspaceId: null,
        },
      ],
    });

    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.key).toBe("project:workspace-default");
  });

  it("sorts workspaces with running services first and marks live service urls", () => {
    const summaries = buildProjectWorkspaceSummaries({
      project,
      issues: [
        createIssue({
          id: "issue-stopped",
          executionWorkspaceId: "exec-stopped",
          updatedAt: new Date("2026-03-27T12:00:00Z"),
        }),
        createIssue({
          id: "issue-live",
          executionWorkspaceId: "exec-live",
          updatedAt: new Date("2026-03-25T12:00:00Z"),
        }),
      ],
      executionWorkspaces: [
        createExecutionWorkspace({
          id: "exec-stopped",
          name: "newer stopped",
          lastUsedAt: new Date("2026-03-27T12:00:00Z"),
          runtimeServices: [
            createRuntimeService({
              id: "service-stopped",
              executionWorkspaceId: "exec-stopped",
              status: "stopped",
              url: "http://127.0.0.1:4100",
            }),
          ],
        }),
        createExecutionWorkspace({
          id: "exec-live",
          name: "older live",
          lastUsedAt: new Date("2026-03-25T12:00:00Z"),
          runtimeServices: [
            createRuntimeService({
              id: "service-live",
              executionWorkspaceId: "exec-live",
              status: "running",
              url: "http://127.0.0.1:4200",
            }),
          ],
        }),
      ],
    });

    expect(summaries[0]).toMatchObject({
      key: "execution:exec-live",
      primaryServiceUrl: "http://127.0.0.1:4200",
      primaryServiceUrlRunning: true,
      runningServiceCount: 1,
    });
    expect(summaries[1]).toMatchObject({
      key: "execution:exec-stopped",
      primaryServiceUrl: "http://127.0.0.1:4100",
      primaryServiceUrlRunning: false,
      runningServiceCount: 0,
    });
  });

  it("groups and sorts large same-workspace issue lists once in O(N log N) instead of re-sorting per issue", () => {
    const COUNT = 1500;
    let updatedAtReads = 0;
    const baseMs = Date.parse("2026-03-01T00:00:00Z");
    const issues = Array.from({ length: COUNT }, (_, index) => {
      // Interleave timestamps so sorting must perform real comparisons.
      const offsetMinutes = (index * 37) % COUNT;
      const issue = createIssue({
        id: `issue-bulk-${index}`,
        executionWorkspaceId: "exec-bulk",
        updatedAt: new Date(baseMs + offsetMinutes * 60_000),
      });
      return new Proxy(issue, {
        get(target, prop, receiver) {
          if (prop === "updatedAt") updatedAtReads += 1;
          return Reflect.get(target, prop, receiver);
        },
      });
    });

    const summaries = buildProjectWorkspaceSummaries({
      project,
      issues,
      executionWorkspaces: [
        createExecutionWorkspace({
          id: "exec-bulk",
          name: "bulk-worktree",
          lastUsedAt: new Date("2026-03-01T00:00:00Z"),
        }),
      ],
    });

    const bulk = summaries.find((summary) => summary.key === "execution:exec-bulk");
    expect(bulk?.linkedIssueCount).toBe(COUNT);
    expect(bulk?.issues).toHaveLength(COUNT);
    expect(bulk?.issues[0]?.updatedAt.getTime()).toBe(baseMs + (COUNT - 1) * 60_000);
    expect(bulk?.issues[COUNT - 1]?.updatedAt.getTime()).toBe(baseMs);
    // Single-pass sort reads updatedAt O(N log N) times (~35k), vs >1M for O(N^2 log N).
    expect(updatedAtReads).toBeLessThan(COUNT * 40);
  });
});

describe("selectProjectTabExecutionWorkspaceIds", () => {
  function toSummary(workspace: ExecutionWorkspace) {
    return {
      id: workspace.id,
      mode: workspace.mode,
      status: workspace.status,
      projectWorkspaceId: workspace.projectWorkspaceId ?? null,
    } as const;
  }

  function scenario(project: Parameters<typeof buildProjectWorkspaceSummaries>[0]["project"]) {
    const executionWorkspaces = [
      createExecutionWorkspace({ id: "isolated", mode: "isolated_workspace", projectWorkspaceId: "workspace-default" }),
      createExecutionWorkspace({ id: "shared-primary", mode: "shared_workspace", projectWorkspaceId: "workspace-default" }),
      createExecutionWorkspace({ id: "shared-secondary", mode: "shared_workspace", projectWorkspaceId: "workspace-secondary" }),
      { ...createExecutionWorkspace({ id: "shared-unlinked", mode: "shared_workspace" }), projectWorkspaceId: null },
      { ...createExecutionWorkspace({ id: "shared-unlinked-issue-secondary", mode: "shared_workspace" }), projectWorkspaceId: null },
      createExecutionWorkspace({ id: "archived", mode: "isolated_workspace", status: "archived" }),
      createExecutionWorkspace({ id: "unreferenced", mode: "isolated_workspace" }),
    ];
    const issues = [
      createIssue({ id: "i1", executionWorkspaceId: "isolated" }),
      createIssue({ id: "i2", executionWorkspaceId: "shared-primary" }),
      createIssue({ id: "i3", executionWorkspaceId: "shared-secondary" }),
      createIssue({ id: "i4", executionWorkspaceId: "shared-unlinked" }),
      createIssue({ id: "i5", executionWorkspaceId: "shared-unlinked-issue-secondary", projectWorkspaceId: "workspace-secondary" }),
      createIssue({ id: "i6", executionWorkspaceId: "archived" }),
      createIssue({ id: "i7", executionWorkspaceId: "isolated" }),
      createIssue({ id: "i8", executionWorkspaceId: "missing" }),
    ];
    return { executionWorkspaces, issues };
  }

  const projects = {
    withPrimary: {
      workspaces: [
        createProjectWorkspace({ id: "workspace-default", isPrimary: true }),
        createProjectWorkspace({ id: "workspace-secondary", isPrimary: false }),
      ],
      primaryWorkspace: null,
    },
    withoutWorkspaces: { workspaces: [], primaryWorkspace: null },
  } as const;

  for (const [label, project] of Object.entries(projects)) {
    it(`builds the same tab from selected full records as from every record (${label})`, () => {
      const { executionWorkspaces, issues } = scenario(project as never);
      const ids = selectProjectTabExecutionWorkspaceIds({
        project: project as never,
        issues,
        summaries: executionWorkspaces.map(toSummary),
      });
      const selected = executionWorkspaces.filter((workspace) => ids.includes(workspace.id));

      expect(buildProjectWorkspaceSummaries({ project: project as never, issues, executionWorkspaces: selected }))
        .toEqual(buildProjectWorkspaceSummaries({ project: project as never, issues, executionWorkspaces }));
      expect(ids).not.toContain("archived");
      // Upstream shows non-shared, non-archived workspaces even with no linked task.
      expect(ids).toContain("unreferenced");
    });
  }

  it("skips shared records without a project workspace when the project has none", () => {
    const { executionWorkspaces, issues } = scenario(projects.withoutWorkspaces as never);
    const ids = selectProjectTabExecutionWorkspaceIds({
      project: projects.withoutWorkspaces as never,
      issues,
      summaries: executionWorkspaces.map(toSummary),
    });
    expect(ids).not.toContain("shared-unlinked");
    expect(ids).toEqual(["isolated", "shared-primary", "shared-secondary", "shared-unlinked-issue-secondary", "unreferenced"]);
  });

  it("skips shared records on the primary workspace and keeps unlinked ones the tab shows", () => {
    const { executionWorkspaces, issues } = scenario(projects.withPrimary as never);
    expect(selectProjectTabExecutionWorkspaceIds({
      project: projects.withPrimary as never,
      issues,
      summaries: executionWorkspaces.map(toSummary),
    })).toEqual(["isolated", "shared-secondary", "shared-unlinked", "shared-unlinked-issue-secondary", "unreferenced"]);
  });
});

describe("resolveProjectWorkspacesTabRoute", () => {
  it("waits while the decision is loading", () => {
    expect(resolveProjectWorkspacesTabRoute({ decisionLoaded: false, failed: false, hasSummaries: false })).toBe("pending");
  });

  it("redirects only on a successful empty result", () => {
    expect(resolveProjectWorkspacesTabRoute({ decisionLoaded: true, failed: false, hasSummaries: false })).toBe("redirect");
    expect(resolveProjectWorkspacesTabRoute({ decisionLoaded: true, failed: false, hasSummaries: true })).toBe("show");
  });

  it("keeps the route on a failed request with no rows, so Retry renders", () => {
    // Isolated workspaces on, no primary workspace, summary request failed:
    // zero rows must not read as "nothing to show".
    expect(resolveProjectWorkspacesTabRoute({ decisionLoaded: true, failed: true, hasSummaries: false })).toBe("error");
  });

  it("recovers through Retry to the loaded tab or, if still empty, the redirect", () => {
    const failed = { decisionLoaded: true, failed: true, hasSummaries: false };
    const retrying = { decisionLoaded: true, failed: true, hasSummaries: false };
    expect([failed, retrying].map(resolveProjectWorkspacesTabRoute)).toEqual(["error", "error"]);
    expect(resolveProjectWorkspacesTabRoute({ decisionLoaded: true, failed: false, hasSummaries: true })).toBe("show");
    expect(resolveProjectWorkspacesTabRoute({ decisionLoaded: true, failed: false, hasSummaries: false })).toBe("redirect");
  });
});
