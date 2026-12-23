import type { ExecutionWorkspace, ExecutionWorkspaceSummary, Issue, Project } from "@paperclipai/shared";

type ProjectWorkspaceLike = Pick<Project, "workspaces" | "primaryWorkspace">;

export type ProjectWorkspaceLinkedIssue = Pick<Issue, "id" | "identifier" | "title" | "updatedAt"> & {
  /** Read by the task preview's session replay rule (`IssueQuicklookCard`). */
  companyId?: string | null;
  status: string;
  priority: string;
  description?: string | null;
  blockerAttention?: Issue["blockerAttention"];
  projectId?: string | null;
  projectWorkspaceId?: string | null;
  executionWorkspaceId?: string | null;
  project?: Issue["project"];
  originKind?: Issue["originKind"];
  originId?: string | null;
};

export interface ProjectWorkspaceSummary {
  key: string;
  kind: "execution_workspace" | "project_workspace";
  workspaceId: string;
  workspaceName: string;
  cwd: string | null;
  branchName: string | null;
  lastUpdatedAt: Date;
  projectWorkspaceId: string | null;
  executionWorkspaceId: string | null;
  executionWorkspaceStatus: ExecutionWorkspace["status"] | null;
  serviceCount: number;
  runningServiceCount: number;
  primaryServiceUrl: string | null;
  primaryServiceUrlRunning: boolean;
  hasRuntimeConfig: boolean;
  linkedIssueCount: number;
  issues: ProjectWorkspaceLinkedIssue[];
}

function toDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function maxDate(...values: Array<Date | string | null | undefined>): Date {
  let latest = new Date(0);
  for (const value of values) {
    const date = toDate(value);
    if (date && date.getTime() > latest.getTime()) latest = date;
  }
  return latest;
}

function primaryWorkspaceId(project: ProjectWorkspaceLike): string | null {
  return project.primaryWorkspace?.id
    ?? project.workspaces.find((workspace) => workspace.isPrimary)?.id
    ?? project.workspaces[0]?.id
    ?? null;
}

function isDefaultSharedExecutionWorkspace(input: {
  executionWorkspace: ExecutionWorkspace;
  issue: ProjectWorkspaceLinkedIssue;
  primaryWorkspaceId: string | null;
}) {
  const linkedProjectWorkspaceId =
    input.executionWorkspace.projectWorkspaceId ?? input.issue.projectWorkspaceId ?? null;
  return input.executionWorkspace.mode === "shared_workspace" && linkedProjectWorkspaceId === input.primaryWorkspaceId;
}

function runtimeServiceSummary(
  services: NonNullable<ExecutionWorkspace["runtimeServices"]> | undefined,
) {
  const serviceCount = services?.length ?? 0;
  const runningServiceCount = services?.filter((service) => service.status === "running").length ?? 0;
  const primaryService =
    services?.find((service) => service.status === "running" && service.url)
    ?? services?.find((service) => service.url)
    ?? null;

  return {
    serviceCount,
    runningServiceCount,
    primaryServiceUrl: primaryService?.url ?? null,
    primaryServiceUrlRunning: primaryService?.status === "running",
  };
}

/**
 * Ids of the execution workspaces the project workspaces tab can surface,
 * decided from lightweight summaries with the same rules as
 * `buildProjectWorkspaceSummaries`: workspaces linked from an issue, excluding
 * archived ones and shared ones on the project's primary (or absent) workspace,
 * plus unlinked workspaces that are neither archived nor `shared_workspace`.
 * The tab then needs full records for these ids only.
 */
export function selectProjectTabExecutionWorkspaceIds(input: {
  project: ProjectWorkspaceLike;
  issues: readonly Pick<ProjectWorkspaceLinkedIssue, "executionWorkspaceId" | "projectWorkspaceId">[];
  summaries: readonly Pick<ExecutionWorkspaceSummary, "id" | "mode" | "status" | "projectWorkspaceId">[];
}): string[] {
  const primaryId = primaryWorkspaceId(input.project);
  const summariesById = new Map(input.summaries.map((summary) => [summary.id, summary] as const));
  const ids = new Set<string>();
  for (const issue of input.issues) {
    if (!issue.executionWorkspaceId || ids.has(issue.executionWorkspaceId)) continue;
    const summary = summariesById.get(issue.executionWorkspaceId);
    if (!summary || summary.status === "archived") continue;
    const linkedProjectWorkspaceId = summary.projectWorkspaceId ?? issue.projectWorkspaceId ?? null;
    if (summary.mode === "shared_workspace" && linkedProjectWorkspaceId === primaryId) continue;
    ids.add(summary.id);
  }
  // Mirrors the unlinked pass in buildProjectWorkspaceSummaries: non-shared,
  // non-archived execution workspaces show even with no linked task.
  for (const summary of input.summaries) {
    if (summary.status === "archived" || summary.mode === "shared_workspace") continue;
    ids.add(summary.id);
  }
  return [...ids].sort();
}

export function buildProjectWorkspaceSummaries(input: {
  project: ProjectWorkspaceLike;
  issues: readonly ProjectWorkspaceLinkedIssue[];
  executionWorkspaces: ExecutionWorkspace[];
}): ProjectWorkspaceSummary[] {
  const primaryId = primaryWorkspaceId(input.project);
  const executionWorkspacesById = new Map(
    input.executionWorkspaces.map((workspace) => [workspace.id, workspace] as const),
  );
  const projectWorkspacesById = new Map(
    input.project.workspaces.map((workspace) => [workspace.id, workspace] as const),
  );
  const summaries = new Map<string, ProjectWorkspaceSummary>();

  for (const issue of input.issues) {
    if (issue.executionWorkspaceId) {
      const executionWorkspace = executionWorkspacesById.get(issue.executionWorkspaceId);
      if (!executionWorkspace) continue;
      if (executionWorkspace.status === "archived") continue;
      if (isDefaultSharedExecutionWorkspace({
        executionWorkspace,
        issue,
        primaryWorkspaceId: primaryId,
      })) continue;

      const key = `execution:${executionWorkspace.id}`;
      const existing = summaries.get(key);
      if (existing) {
        existing.issues.push(issue);
        existing.linkedIssueCount = existing.issues.length;
        existing.lastUpdatedAt = maxDate(existing.lastUpdatedAt, issue.updatedAt);
      } else {
        const runtimeSummary = runtimeServiceSummary(executionWorkspace.runtimeServices);
        summaries.set(key, {
          key,
          kind: "execution_workspace",
          workspaceId: executionWorkspace.id,
          workspaceName: executionWorkspace.name,
          cwd: executionWorkspace.cwd ?? null,
          branchName: executionWorkspace.branchName ?? executionWorkspace.baseRef ?? null,
          lastUpdatedAt: maxDate(
            executionWorkspace.lastUsedAt,
            executionWorkspace.updatedAt,
            issue.updatedAt,
          ),
          projectWorkspaceId: executionWorkspace.projectWorkspaceId ?? issue.projectWorkspaceId ?? null,
          executionWorkspaceId: executionWorkspace.id,
          executionWorkspaceStatus: executionWorkspace.status,
          ...runtimeSummary,
          hasRuntimeConfig: Boolean(
            executionWorkspace.config?.workspaceRuntime
            ?? projectWorkspacesById.get(executionWorkspace.projectWorkspaceId ?? issue.projectWorkspaceId ?? "")?.runtimeConfig?.workspaceRuntime,
          ),
          linkedIssueCount: 1,
          issues: [issue],
        });
      }
      continue;
    }

    if (!issue.projectWorkspaceId || issue.projectWorkspaceId === primaryId) continue;
    const projectWorkspace = projectWorkspacesById.get(issue.projectWorkspaceId);
    if (!projectWorkspace) continue;

    const key = `project:${projectWorkspace.id}`;
    const existing = summaries.get(key);
    if (existing) {
      existing.issues.push(issue);
      existing.linkedIssueCount = existing.issues.length;
      existing.lastUpdatedAt = maxDate(existing.lastUpdatedAt, issue.updatedAt);
    } else {
      const runtimeSummary = runtimeServiceSummary(projectWorkspace.runtimeServices);
      summaries.set(key, {
        key,
        kind: "project_workspace",
        workspaceId: projectWorkspace.id,
        workspaceName: projectWorkspace.name,
        cwd: projectWorkspace.cwd ?? null,
        branchName: projectWorkspace.repoRef ?? projectWorkspace.defaultRef ?? null,
        lastUpdatedAt: maxDate(projectWorkspace.updatedAt, issue.updatedAt),
        projectWorkspaceId: projectWorkspace.id,
        executionWorkspaceId: null,
        executionWorkspaceStatus: null,
        ...runtimeSummary,
        hasRuntimeConfig: Boolean(projectWorkspace.runtimeConfig?.workspaceRuntime),
        linkedIssueCount: 1,
        issues: [issue],
      });
    }
  }

  for (const summary of summaries.values()) {
    if (summary.issues.length > 1) {
      summary.issues.sort(
        (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
      );
    }
  }

  for (const executionWorkspace of input.executionWorkspaces) {
    const key = `execution:${executionWorkspace.id}`;
    if (summaries.has(key)) continue;
    if (executionWorkspace.status === "archived") continue;
    if (executionWorkspace.mode === "shared_workspace") continue;
    const runtimeSummary = runtimeServiceSummary(executionWorkspace.runtimeServices);
    summaries.set(key, {
      key,
      kind: "execution_workspace",
      workspaceId: executionWorkspace.id,
      workspaceName: executionWorkspace.name,
      cwd: executionWorkspace.cwd ?? null,
      branchName: executionWorkspace.branchName ?? executionWorkspace.baseRef ?? null,
      lastUpdatedAt: maxDate(executionWorkspace.lastUsedAt, executionWorkspace.updatedAt),
      projectWorkspaceId: executionWorkspace.projectWorkspaceId ?? null,
      executionWorkspaceId: executionWorkspace.id,
      executionWorkspaceStatus: executionWorkspace.status,
      ...runtimeSummary,
      hasRuntimeConfig: Boolean(
        executionWorkspace.config?.workspaceRuntime
        ?? projectWorkspacesById.get(executionWorkspace.projectWorkspaceId ?? "")?.runtimeConfig?.workspaceRuntime,
      ),
      linkedIssueCount: 0,
      issues: [],
    });
  }

  for (const projectWorkspace of input.project.workspaces) {
    const key = `project:${projectWorkspace.id}`;
    if (summaries.has(key)) continue;
    const shouldSurfaceWorkspace =
      projectWorkspace.isPrimary
      || Boolean(projectWorkspace.runtimeConfig?.workspaceRuntime)
      || (projectWorkspace.runtimeServices?.length ?? 0) > 0;
    if (!shouldSurfaceWorkspace) continue;
    const runtimeSummary = runtimeServiceSummary(projectWorkspace.runtimeServices);
    summaries.set(key, {
      key,
      kind: "project_workspace",
      workspaceId: projectWorkspace.id,
      workspaceName: projectWorkspace.name,
      cwd: projectWorkspace.cwd ?? null,
      branchName: projectWorkspace.repoRef ?? projectWorkspace.defaultRef ?? null,
      lastUpdatedAt: maxDate(projectWorkspace.updatedAt),
      projectWorkspaceId: projectWorkspace.id,
      executionWorkspaceId: null,
      executionWorkspaceStatus: null,
      ...runtimeSummary,
      hasRuntimeConfig: Boolean(projectWorkspace.runtimeConfig?.workspaceRuntime),
      linkedIssueCount: 0,
      issues: [],
    });
  }

  return [...summaries.values()].sort((a, b) => {
    const liveDiff = Number(b.runningServiceCount > 0) - Number(a.runningServiceCount > 0);
    if (liveDiff !== 0) return liveDiff;
    const diff = b.lastUpdatedAt.getTime() - a.lastUpdatedAt.getTime();
    return diff !== 0 ? diff : a.workspaceName.localeCompare(b.workspaceName);
  });
}

export type ProjectWorkspacesTabRoute = "pending" | "error" | "show" | "redirect";

/**
 * Decides what the Workspaces tab does. Only a successful empty result may
 * redirect away; a failed request keeps the route so its Retry stays reachable.
 */
export function resolveProjectWorkspacesTabRoute(input: {
  decisionLoaded: boolean;
  failed: boolean;
  hasSummaries: boolean;
}): ProjectWorkspacesTabRoute {
  if (!input.decisionLoaded) return "pending";
  if (input.failed) return "error";
  return input.hasSummaries ? "show" : "redirect";
}
